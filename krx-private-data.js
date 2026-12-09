const PRIVATE_REPOSITORY = 'moodblanc/krx-strategy-private-data';
const DEFAULT_DATA_PATH = 'data/latest.json';
const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MAX_RENDERED_ROWS = 100;
const MARKET_CODES = ['KOSPI', 'KOSDAQ'];

/** A deliberately non-sensitive error category suitable for display in a public page. */
export class KrxDataError extends Error {
  constructor(code) {
    super(code);
    this.name = 'KrxDataError';
    this.code = code;
  }
}

function safeError(code) {
  return new KrxDataError(code);
}

function makeContentsUrl(path) {
  const cleaned = String(path || '').trim().replace(/^\/+|\/+$/g, '');
  const segments = cleaned.split('/');
  if (!cleaned || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw safeError('invalid-path');
  }
  return `${GITHUB_API}/repos/${PRIVATE_REPOSITORY}/contents/${segments.map(encodeURIComponent).join('/')}`;
}

function decodeBase64Utf8(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw safeError('invalid-content');
  }
  try {
    const binary = atob(encoded.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw safeError('invalid-content');
  }
}

/**
 * Read data/latest.json from the fixed private repository using a user-supplied PAT.
 * The caller owns the token and should discard it immediately after this promise settles.
 */
export function createKrxDataClient(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Fetch API is required');

  return {
    async fetchLatest({ token, path = DEFAULT_DATA_PATH, signal } = {}) {
      if (typeof token !== 'string' || !token.trim()) throw safeError('missing-token');
      const url = makeContentsUrl(path);
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          mode: 'cors',
          cache: 'no-store',
          redirect: 'error',
          credentials: 'omit',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token.trim()}`,
            'X-GitHub-Api-Version': API_VERSION
          },
          signal
        });
      } catch {
        throw safeError(signal?.aborted ? 'aborted' : 'network');
      }

      if (!response || !response.ok) {
        const status = Number(response?.status) || 0;
        if (status === 401) throw safeError('unauthorized');
        if (status === 403 || status === 429) throw safeError('forbidden-or-rate-limited');
        if (status === 404) throw safeError('not-found-or-no-access');
        throw safeError('http');
      }

      let envelope;
      try {
        envelope = await response.json();
      } catch {
        throw safeError('invalid-content');
      }
      if (!envelope || envelope.type !== 'file' || envelope.encoding !== 'base64' || typeof envelope.content !== 'string') {
        throw safeError('invalid-content');
      }

      let payload;
      try {
        payload = JSON.parse(decodeBase64Utf8(envelope.content));
      } catch (error) {
        if (error instanceof KrxDataError) throw error;
        throw safeError('invalid-content');
      }
      return normalizeLatestSnapshot(payload);
    }
  };
}

const DISPLAY_FIELDS = [
  ['종목코드', ['code']],
  ['종목명', ['name']],
  ['시가', ['open']],
  ['고가', ['high']],
  ['저가', ['low']],
  ['종가', ['close']],
  ['거래량', ['volume']],
  ['거래대금(원)', ['turnover_krw']],
  ['시가총액(원)', ['market_cap_krw']]
];

function primitiveText(value) {
  if (typeof value === 'string') return value.slice(0, 160);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return '';
}

function firstValue(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return '';
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key)) {
      const value = primitiveText(object[key]);
      if (value) return value;
    }
  }
  return '';
}

function normalizedDate(value) {
  const text = primitiveText(value).trim();
  let normalized = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) normalized = text;
  else if (/^\d{8}$/.test(text)) normalized = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (!normalized) return '';
  const [year, month, day] = normalized.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
    ? normalized
    : '';
}

/** Normalize collector.py's markets.KOSPI/KOSDAQ snapshot without combining their dates. */
export function normalizeLatestSnapshot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || !payload.markets || typeof payload.markets !== 'object' || Array.isArray(payload.markets)) {
    throw safeError('invalid-content');
  }

  const markets = {};
  for (const marketCode of MARKET_CODES) {
    const marketPayload = payload.markets[marketCode];
    if (!marketPayload || typeof marketPayload !== 'object' || Array.isArray(marketPayload)
        || !Array.isArray(marketPayload.records)) {
      throw safeError('invalid-content');
    }
    const marketDate = normalizedDate(marketPayload.date);
    if (!marketDate) throw safeError('invalid-content');

    const rows = marketPayload.records.map((record) => {
      if (!record || typeof record !== 'object' || Array.isArray(record)
          || normalizedDate(record.date) !== marketDate) {
        throw safeError('invalid-content');
      }
      return {
        date: marketDate,
        cells: DISPLAY_FIELDS.map(([, keys]) => firstValue(record, keys))
      };
    });

    markets[marketCode] = Object.freeze({
      date: marketDate,
      count: rows.length,
      truncated: rows.length > MAX_RENDERED_ROWS,
      rows: rows.slice(0, MAX_RENDERED_ROWS)
    });
  }

  return Object.freeze({ markets: Object.freeze(markets) });
}

function messageFor(code) {
  const messages = {
    'missing-token': '읽기 전용 GitHub 토큰을 입력해 주세요.',
    'invalid-path': '데이터 파일 경로를 확인해 주세요.',
    unauthorized: '인증에 실패했습니다. 토큰과 만료 여부를 확인해 주세요.',
    'forbidden-or-rate-limited': '저장소 권한이 없거나 GitHub 요청 한도에 도달했습니다.',
    'not-found-or-no-access': '파일이 없거나 토큰에 저장소 접근 권한이 없습니다.',
    network: 'GitHub에 연결할 수 없습니다. 네트워크와 Pages의 HTTPS 연결을 확인해 주세요.',
    aborted: '요청이 취소되었습니다.',
    'invalid-content': '파일 형식 또는 JSON 데이터 형식을 확인할 수 없습니다.',
    http: 'GitHub가 요청을 처리하지 못했습니다.'
  };
  return messages[code] || '데이터를 불러오지 못했습니다.';
}

function setStatus(status, message, state = 'info') {
  status.textContent = message;
  status.dataset.state = state;
}

function clearTableBody(body) {
  body.replaceChildren();
}

function appendCell(documentRef, row, value) {
  const cell = documentRef.createElement('td');
  cell.textContent = value;
  row.appendChild(cell);
}

/** Bind the HTML fragment. No credential is persisted, logged, or placed in a URL. */
export function mountKrxPrivateDataPanel(root, options = {}) {
  const documentRef = root?.ownerDocument || globalThis.document;
  if (!root || !documentRef) throw new TypeError('A panel root element is required');

  const tokenInput = root.querySelector('[data-krx-token]');
  const pathInput = root.querySelector('[data-krx-path]');
  const loadButton = root.querySelector('[data-krx-load]');
  const logoutButton = root.querySelector('[data-krx-clear]');
  const status = root.querySelector('[data-krx-status]');
  const marketViews = Object.fromEntries(MARKET_CODES.map((market) => [market, {
    date: root.querySelector(`[data-krx-date="${market}"]`),
    count: root.querySelector(`[data-krx-count="${market}"]`),
    limit: root.querySelector(`[data-krx-limit="${market}"]`),
    tbody: root.querySelector(`[data-krx-rows="${market}"]`)
  }]));
  const client = options.client || createKrxDataClient(options.fetchImpl);
  let activeController = null;
  let activeCleanup = null;
  let generation = 0;

  const clearView = () => {
    for (const view of Object.values(marketViews)) {
      clearTableBody(view.tbody);
      view.date.textContent = '—';
      view.count.textContent = '0';
      view.limit.textContent = '';
    }
  };

  const clearActiveRequest = () => {
    generation += 1;
    if (activeController) activeController.abort();
    activeController = null;
    if (activeCleanup) activeCleanup();
    activeCleanup = null;
    tokenInput.value = '';
    loadButton.disabled = false;
  };

  const onLoad = async () => {
    let token = tokenInput.value;
    clearActiveRequest();
    clearView();
    const requestGeneration = generation;
    tokenInput.value = '';
    if (!token.trim()) {
      setStatus(status, messageFor('missing-token'), 'error');
      token = '';
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    activeCleanup = () => { token = ''; };
    loadButton.disabled = true;
    setStatus(status, 'KOSPI·KOSDAQ의 각 기준일 데이터를 확인하고 있습니다…', 'loading');

    try {
      const snapshot = await client.fetchLatest({
        token,
        path: pathInput.value || DEFAULT_DATA_PATH,
        signal: controller.signal
      });
      if (requestGeneration !== generation) return;
      for (const marketCode of MARKET_CODES) {
        const data = snapshot.markets[marketCode];
        const view = marketViews[marketCode];
        view.date.textContent = data.date || '날짜 확인 불가';
        view.count.textContent = String(data.count);
        clearTableBody(view.tbody);
        for (const item of data.rows) {
          const row = documentRef.createElement('tr');
          appendCell(documentRef, row, item.date || '—');
          for (const value of item.cells) appendCell(documentRef, row, value || '—');
          view.tbody.appendChild(row);
        }
        if (data.truncated) {
          view.limit.textContent = `표시 한도: ${MAX_RENDERED_ROWS}건. 전체 ${data.count}건 중 앞의 ${MAX_RENDERED_ROWS}건만 표시합니다.`;
        }
      }
      setStatus(status, 'KRX 일별 스냅샷 로드 완료 · 시장별 기준일을 각각 표시합니다. 백테스트는 별도 결과 패널에서 실행합니다.', 'success');
    } catch (error) {
      if (requestGeneration !== generation) return;
      clearView();
      const code = error instanceof KrxDataError ? error.code : 'network';
      setStatus(status, messageFor(code), 'error');
    } finally {
      token = '';
      if (requestGeneration === generation) {
        activeController = null;
        activeCleanup = null;
        loadButton.disabled = false;
      }
    }
  };

  const onLogout = () => {
    clearActiveRequest();
    clearView();
    setStatus(status, '연결 해제됨. 토큰과 표시 데이터를 지웠습니다.', 'info');
  };

  loadButton.addEventListener('click', onLoad);
  logoutButton.addEventListener('click', onLogout);
  const onPageHide = () => {
    clearActiveRequest();
    clearView();
  };
  globalThis.addEventListener?.('pagehide', onPageHide, { once: true });

  setStatus(status, '연결 전입니다. 읽기 전용 PAT는 이 페이지에서만 입력하세요.', 'info');
  return {
    logout: onLogout,
    destroy() {
      onLogout();
      loadButton.removeEventListener('click', onLoad);
      logoutButton.removeEventListener('click', onLogout);
      globalThis.removeEventListener?.('pagehide', onPageHide);
    }
  };
}

export const krxPrivateDataConfig = Object.freeze({ repository: PRIVATE_REPOSITORY, defaultPath: DEFAULT_DATA_PATH });
