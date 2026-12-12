import { assessMarketDataFreshness } from './freshness.js';

export const WORKER_ORIGIN = 'https://krx-worker-password-prototype.dydgml5522.workers.dev';
export const SNAPSHOT_PATH = 'data/private-signals/us.json';
const SESSION_TTL_MS = 15 * 60 * 1000;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_ENVELOPE_CHARS = 4_500_000;
const MAX_RENDERED_SIGNALS = 200;
const SOURCE_FIELDS = ['provider', 'feed', 'dataset', 'universe', 'universeDate', 'candidateCount', 'basis', 'price_basis', 'adjustment', 'currency', 'timezone', 'benchmark', 'description'];
const SOURCE_LABELS = {
  provider: '제공자', feed: '피드', dataset: '데이터셋', universe: '대상 범위', basis: '기준',
  universeDate: '현재 종목 대상 기준일', candidateCount: '대상 종목 수',
  price_basis: '가격 기준', adjustment: '조정 방식', currency: '통화', timezone: '시간대',
  benchmark: '비교 지수', description: '설명'
};
const SIGNAL_ACTION_LABELS = { BUY: '매수', SELL: '매도', HOLD: '보유', TARGET: '목표' };

export class DashboardError extends Error {
  constructor(code) {
    super(code);
    this.name = 'DashboardError';
    this.code = code;
  }
}

function safeError(code) {
  return new DashboardError(code);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireOk(response) {
  if (response?.ok) return response;
  if (Number(response?.status) === 401) throw safeError('unauthorized');
  if (Number(response?.status) === 403) throw safeError('forbidden');
  if ([502, 503].includes(Number(response?.status))) throw safeError('upstream-unavailable');
  throw safeError('http');
}

async function postJson(endpoint, body, token, fetchImpl, signal) {
  if (typeof fetchImpl !== 'function') throw safeError('network');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetchImpl(`${WORKER_ORIGIN}/api${endpoint}`, {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers,
      body: JSON.stringify(body),
      signal
    });
  } catch {
    throw safeError('network');
  }
  return requireOk(response);
}

function decodeBase64Utf8(encoded) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > MAX_ENVELOPE_CHARS) throw safeError('invalid-content');
  try {
    const binary = atob(encoded.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw safeError('invalid-content');
  }
}

export function normalizeSnapshot(payload) {
  if (!isPlainObject(payload) || ![1, 2].includes(payload.schemaVersion) || !isIsoDate(payload.asOfDate)
      || !isPlainObject(payload.source) || !isPlainObject(payload.strategies)) {
    throw safeError('invalid-content');
  }
  if (payload.schemaVersion === 2 && (payload.mode !== 'signals-only' || payload.tradingEnabled !== false)) {
    throw safeError('invalid-content');
  }
  const strategies = {};
  for (const [pipelineKey, key] of [['US MOM_LOWVOL', 'us-lowvol'], ['US E', 'us-e']]) {
    const strategy = payload.strategies[pipelineKey];
    if (strategy === undefined || strategy === null) {
      strategies[key] = { state: 'missing', rows: [] };
      continue;
    }
    if (!isPlainObject(strategy)) {
      strategies[key] = { state: 'invalid', rows: [] };
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(strategy, 'signals')) {
      strategies[key] = { state: 'missing', rows: [] };
      continue;
    }
    if (!Array.isArray(strategy.signals) || strategy.signals.some((row) => !isPlainObject(row))) {
      strategies[key] = { state: 'invalid', rows: [] };
      continue;
    }
    let rows = strategy.signals;
    if (payload.schemaVersion === 2) {
      const reasonDictionary = strategy.reasonDictionary;
      const timingDictionary = strategy.timingDictionary;
      const validDictionary = (dict) => Array.isArray(dict) && dict.every((entry) => typeof entry === 'string');
      const validCode = (code, dict) => Number.isSafeInteger(code) && code >= 0 && code < dict.length;
      if (!validDictionary(reasonDictionary) || !validDictionary(timingDictionary)
          || strategy.count !== rows.length
          || rows.some((row) => !Array.isArray(row.reasonCodes)
            || !row.reasonCodes.every((code) => validCode(code, reasonDictionary))
            || !(row.timingCode === null || validCode(row.timingCode, timingDictionary)))) {
        strategies[key] = { state: 'invalid', rows: [] };
        continue;
      }
      rows = rows.map(({ reasonCodes, timingCode, ...row }) => ({
        ...row,
        reasons: reasonCodes.map((code) => reasonDictionary[code]),
        timing: timingCode === null ? '' : timingDictionary[timingCode]
      }));
    }
    strategies[key] = { state: 'available', rows };
  }
  return {
    schema_version: 1,
    as_of: payload.asOfDate,
    source: payload.source,
    strategies
  };
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function decodeFileEnvelope(envelope) {
  if (!isPlainObject(envelope) || envelope.type !== 'file' || envelope.encoding !== 'base64' || typeof envelope.content !== 'string') {
    throw safeError('invalid-content');
  }
  let payload;
  try {
    payload = JSON.parse(decodeBase64Utf8(envelope.content));
  } catch (error) {
    if (error instanceof DashboardError) throw error;
    throw safeError('invalid-content');
  }
  return normalizeSnapshot(payload);
}

export function createPrivateSignalsClient(fetchImpl = globalThis.fetch) {
  let token = null;
  let expiresAt = 0;
  let expiryTimer = null;

  const clear = () => {
    if (expiryTimer !== null) globalThis.clearTimeout(expiryTimer);
    expiryTimer = null;
    token = null;
    expiresAt = 0;
  };

  const expire = () => {
    if (!token) return;
    if (Date.now() < expiresAt) {
      expiryTimer = globalThis.setTimeout(expire, expiresAt - Date.now());
      return;
    }
    clear();
    globalThis.dispatchEvent?.(new CustomEvent('private-signals-auth-change', { detail: { authenticated: false } }));
  };

  const getToken = () => {
    if (token && Date.now() >= expiresAt) clear();
    return token;
  };

  const login = async (password, { signal } = {}) => {
    clear();
    if (typeof password !== 'string' || !password || new TextEncoder().encode(password).byteLength > 1024) throw safeError('invalid-password');
    let response;
    try {
      response = await postJson('/login', { password }, null, fetchImpl, signal);
    } catch (error) {
      if (error instanceof DashboardError && error.code === 'unauthorized') throw safeError('invalid-credentials');
      throw error;
    }
    let payload;
    try { payload = await response.json(); } catch { throw safeError('invalid-response'); }
    if (!isPlainObject(payload) || payload.authenticated !== true || typeof payload.token !== 'string'
        || payload.token.length > 2048 || !SESSION_TOKEN_PATTERN.test(payload.token)) {
      throw safeError('invalid-response');
    }
    token = payload.token;
    expiresAt = Date.now() + SESSION_TTL_MS;
    expiryTimer = globalThis.setTimeout(expire, SESSION_TTL_MS);
    globalThis.dispatchEvent?.(new CustomEvent('private-signals-auth-change', { detail: { authenticated: true } }));
  };

  const fetchLatest = async ({ signal } = {}) => {
    const activeToken = getToken();
    if (!activeToken) throw safeError('unauthorized');
    try {
      const response = await postJson('/krx/file', { path: SNAPSHOT_PATH }, activeToken, fetchImpl, signal);
      let envelope;
      try { envelope = await response.json(); } catch { throw safeError('invalid-content'); }
      return decodeFileEnvelope(envelope);
    } catch (error) {
      if (error instanceof DashboardError && error.code === 'unauthorized') clear();
      throw error;
    }
  };

  const clearForPageHide = () => clear();
  globalThis.addEventListener?.('pagehide', clearForPageHide, { once: true });
  return { login, fetchLatest, clear, getToken, isAuthenticated: () => Boolean(getToken()) };
}

function scalarText(value, maxLength = 240) {
  if (typeof value === 'string') return value.trim().slice(0, maxLength);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return '';
}

function firstText(row, keys) {
  for (const key of keys) {
    const value = scalarText(row?.[key]);
    if (value) return value;
  }
  return '';
}

export function signalActionLabel(value) {
  const text = scalarText(value);
  return text ? (SIGNAL_ACTION_LABELS[text.toUpperCase()] || text) : '시그널 이름 없음';
}

export function selectUSStrategyRows(rows, heldTickers) {
  const tickers = new Set(String(heldTickers || '').toUpperCase().split(/[\s,;]+/).filter(Boolean));
  const priorityRank = { BUY: 0, TARGET: 1 };
  const priorityRows = rows
    .filter((row) => scalarText(row.action).toUpperCase() !== 'SELL')
    .sort((left, right) => (priorityRank[scalarText(left.action).toUpperCase()] ?? 2)
      - (priorityRank[scalarText(right.action).toUpperCase()] ?? 2));
  const limitedPriorityRows = priorityRows.slice(0, MAX_RENDERED_SIGNALS);
  const sellRows = rows.filter((row) => scalarText(row.action).toUpperCase() === 'SELL'
    && tickers.has(firstText(row, ['ticker', 'symbol', 'code']).toUpperCase()));
  return {
    priorityRows: limitedPriorityRows,
    sellRows,
    omittedPriorityCount: priorityRows.length - limitedPriorityRows.length,
    totalSellCount: rows.filter((row) => scalarText(row.action).toUpperCase() === 'SELL').length
  };
}

function listText(value) {
  if (!Array.isArray(value)) return scalarText(value);
  return value.slice(0, 12).map((item) => scalarText(item, 120)).filter(Boolean).join(' · ');
}

function addTextElement(documentRef, parent, tag, className, text) {
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function renderSourceBasis(documentRef, source) {
  const entries = SOURCE_FIELDS
    .filter((key) => Object.prototype.hasOwnProperty.call(source, key))
    .map((key) => [SOURCE_LABELS[key], scalarText(source[key])])
    .filter(([, value]) => value);
  if (!entries.length) return '출처 및 기준 메타데이터가 제공되지 않았습니다.';
  return entries.map(([key, value]) => `${key}: ${value}`).join(' · ');
}

function renderSignals(documentRef, container, rows, currency, limit = MAX_RENDERED_SIGNALS) {
  container.replaceChildren();
  const fragment = documentRef.createDocumentFragment();
  const displayedRows = limit === null ? rows : rows.slice(0, limit);
  for (const row of displayedRows) {
    const card = documentRef.createElement('article');
    card.className = 'signal-card';
    const top = documentRef.createElement('div');
    top.className = 'signal-top';
    const name = addTextElement(documentRef, top, 'span', 'signal-name', firstText(row, ['ticker', 'symbol', 'code', 'name']) || '종목 정보 없음');
    const action = addTextElement(documentRef, top, 'span', 'signal-action', signalActionLabel(firstText(row, ['action', 'signal', 'status'])));
    card.appendChild(top);
    // Keep all dynamic text on textContent; no remote content is parsed as markup.
    const details = [];
    const price = row.close ?? row.price;
    if (typeof price === 'number' && Number.isFinite(price)) details.push(`${currency ? `${currency} ` : ''}${price}`);
    const signalDate = firstText(row, ['date', 'as_of', 'signal_date']);
    if (signalDate) details.push(`기준일: ${signalDate}`);
    const reasons = listText(row.reasons ?? row.basis ?? row.reason);
    const timing = firstText(row, ['timing', 'next_step']);
    addTextElement(documentRef, card, 'p', 'signal-detail', details.length ? details.join(' · ') : '가격 및 시그널 날짜가 제공되지 않았습니다.');
    addTextElement(documentRef, card, 'p', 'signal-basis', [reasons, timing].filter(Boolean).join(' · ') || '시그널별 근거가 제공되지 않았습니다.');
    fragment.appendChild(card);
  }
  if (displayedRows.length < rows.length) {
    addTextElement(documentRef, fragment, 'p', 'help-text', `제공된 시그널 ${rows.length}개 중 ${displayedRows.length}개를 표시합니다.`);
  }
  container.appendChild(fragment);
}

function setStatus(element, message, state = 'info') {
  element.textContent = message;
  element.dataset.state = state;
}

function marketLocalDate(market, now = new Date()) {
  const timeZone = market === 'US' ? 'America/New_York' : 'Asia/Seoul';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function displayStrategy(documentRef, key, count, stateElement, resultsElement, snapshot, currency, isFresh, heldTickers = null) {
  const signals = snapshot.strategies[key];
  count.textContent = isFresh ? (signals.state === 'available' ? `${signals.rows.length}개 제공` : '누락') : '표시 안 함';
  count.dataset.state = isFresh && signals.state === 'available' ? 'success' : (signals.state === 'invalid' || !isFresh ? 'warning' : 'neutral');
  resultsElement.replaceChildren();
  resultsElement.hidden = true;
  if (!isFresh) {
    setStatus(stateElement, '미국 스냅샷이 오래되었거나 날짜가 유효하지 않아 시그널을 표시하지 않습니다.', 'error');
    return;
  }
  if (signals.state === 'missing') {
    setStatus(stateElement, '제공된 스냅샷에 이 전략이 없습니다.', 'warning');
    return;
  }
  if (signals.state === 'invalid') {
    setStatus(stateElement, '이 전략 항목의 형식이 잘못되어 시그널을 표시하지 않습니다.', 'error');
    return;
  }
  let rowsToRender = signals.rows;
  let selection = null;
  if (key === 'us-e') {
    selection = selectUSStrategyRows(signals.rows, heldTickers?.value || '');
    rowsToRender = [...selection.priorityRows, ...selection.sellRows];
    const filterText = heldTickers?.value.trim() || '';
    const sellSummary = selection.totalSellCount === 0 ? ''
      : filterText
        ? selection.sellRows.length
          ? ` 입력한 보유 티커에 해당하는 조건부 매도 ${selection.sellRows.length}개를 표시합니다.`
          : ' 입력한 보유 티커와 일치하는 조건부 매도 신호가 없습니다.'
        : ` 조건부 매도 ${selection.totalSellCount}개는 보유 티커를 입력하면 해당 종목에 한해 표시됩니다.`;
    setStatus(stateElement, signals.rows.length
      ? `미국 전략 후보입니다. 매수·목표 편입을 우선 표시합니다.${sellSummary}`
      : '미국 전략 후보입니다. 현재 시그널이 제공되지 않았습니다.', 'info');
  } else {
    setStatus(stateElement, signals.rows.length ? '스냅샷에서 현재 시그널을 제공했습니다.' : '스냅샷에 이 전략의 현재 시그널이 없습니다.', signals.rows.length ? 'success' : 'info');
  }
  if (rowsToRender.length) {
    renderSignals(documentRef, resultsElement, rowsToRender, currency, key === 'us-e' ? null : MAX_RENDERED_SIGNALS);
    if (selection?.omittedPriorityCount) {
      addTextElement(documentRef, resultsElement, 'p', 'help-text', `나머지 우선순위 신호 ${selection.omittedPriorityCount}개는 표시 한도로 생략되었습니다. 조건부 매도 신호는 종목 수 제한 없이 표시합니다.`);
    }
    resultsElement.hidden = false;
  } else if (selection?.totalSellCount) {
    setStatus(stateElement, `미국 전략 후보입니다. 매수·목표 편입 신호가 없으며, ${heldTickers?.value.trim() ? '입력한 보유 티커와 일치하는 조건부 매도 신호가 없습니다.' : `조건부 매도 ${selection.totalSellCount}개는 보유 티커를 입력하면 해당 종목에 한해 표시됩니다.`}`, 'info');
  }
}

function friendlyMessage(error) {
  const messages = {
    'invalid-password': '비밀번호는 UTF-8 기준 1,024바이트 이하여야 합니다.',
    unauthorized: '세션이 없거나 만료되었습니다. 다시 로그인하세요.',
    'invalid-credentials': '로그인에 실패했습니다. 아이디는 owner이며 기존 Worker 대시보드 비밀번호를 확인해 주세요.',
    forbidden: '서버가 이 페이지의 출처 또는 요청을 거부했습니다.',
    'upstream-unavailable': '서버에서 비공개 파일을 읽지 못했습니다. 잠시 후 다시 시도하세요.',
    network: '서버에 연결할 수 없습니다. 연결을 확인한 뒤 다시 시도하세요.',
    'invalid-response': '서버가 올바르지 않은 로그인 응답을 반환했습니다.',
    'invalid-content': '서버가 형식이 잘못된 응답 또는 스냅샷을 반환했습니다.',
    http: '서버가 요청을 완료하지 못했습니다.'
  };
  return messages[error?.code] || '요청을 완료하지 못했습니다.';
}

export function mountDashboard(documentRef = globalThis.document, client = createPrivateSignalsClient()) {
  const $ = (id) => documentRef.getElementById(id);
  const form = $('login-form');
  const usernameInput = $('username');
  const passwordInput = $('password');
  const loginButton = $('login-button');
  const refreshButton = $('refresh-button');
  const signoutButton = $('signout-button');
  const status = $('status');
  const authIndicator = $('auth-indicator');
  const freshness = $('us-freshness');
  const asOf = $('us-as-of');
  const snapshotMeta = $('snapshot-meta');
  const sourceBasis = $('source-basis');
  const freshnessNote = $('freshness-note');
  const heldTickers = $('held-tickers');
  const strategies = [
    { key: 'us-lowvol', count: $('lowvol-count'), state: $('lowvol-state'), results: $('lowvol-results') },
    { key: 'us-e', count: $('e-count') || documentRef.createElement('span'), state: $('e-state'), results: $('e-results') }
  ];
  let requestSequence = 0;
  let activeController = null;
  let loadedSnapshot = null;
  let loadedCurrency = '';
  let loadedFreshness = false;
  let loginPending = false;

  const syncAuth = () => {
    const authenticated = client.isAuthenticated();
    authIndicator.textContent = authenticated ? '로그인됨 · 메모리에만 보관' : '로그아웃';
    authIndicator.dataset.state = authenticated ? 'success' : 'neutral';
    refreshButton.disabled = !authenticated;
    signoutButton.disabled = !authenticated;
    loginButton.disabled = authenticated || loginPending;
    usernameInput.disabled = authenticated;
    passwordInput.disabled = authenticated;
  };

  const clearRenderedData = () => {
    loadedSnapshot = null;
    loadedCurrency = '';
    loadedFreshness = false;
    if (heldTickers) heldTickers.value = '';
    freshness.textContent = '불러오지 않음';
    freshness.dataset.state = 'neutral';
    asOf.textContent = '제공된 스냅샷 날짜 없음';
    snapshotMeta.hidden = true;
    sourceBasis.textContent = '출처 및 기준 메타데이터가 제공되지 않았습니다.';
    freshnessNote.textContent = '';
    for (const strategy of strategies) {
      strategy.count.textContent = '불러오지 않음';
      strategy.count.dataset.state = 'neutral';
      strategy.state.textContent = '비공개 스냅샷을 불러오지 않았습니다.';
      strategy.state.dataset.state = 'info';
      strategy.results.replaceChildren();
      strategy.results.hidden = true;
    }
  };

  const refresh = async () => {
    requestSequence += 1;
    const sequence = requestSequence;
    if (activeController) activeController.abort();
    activeController = new AbortController();
    const controller = activeController;
    clearRenderedData();
    refreshButton.disabled = true;
    setStatus(status, '비공개 스냅샷을 요청하고 있습니다…', 'loading');
    try {
      const snapshot = await client.fetchLatest({ signal: controller.signal });
      if (sequence !== requestSequence) return;
      const assessment = assessMarketDataFreshness(snapshot.as_of, 'US');
      const futureDated = snapshot.as_of > marketLocalDate('US');
      const isFresh = assessment.current && !futureDated;
      const currency = scalarText(snapshot.source.currency, 12) || 'USD';
      loadedSnapshot = snapshot;
      loadedCurrency = currency;
      loadedFreshness = isFresh;
      freshness.textContent = isFresh ? '최신' : '오래됨 — 시그널 표시 안 함';
      freshness.dataset.state = isFresh ? 'success' : 'warning';
      asOf.textContent = `스냅샷 기준일: ${snapshot.as_of}`;
      sourceBasis.textContent = renderSourceBasis(documentRef, snapshot.source);
      freshnessNote.textContent = isFresh
        ? `미국 시장의 가장 최근 완료 세션 기준일: ${assessment.expectedDate}. 시그널 표시 전에 최신 여부를 이 페이지에서 확인합니다.`
        : futureDated
          ? `스냅샷 날짜 ${snapshot.as_of}이(가) 미국 시장 날짜(${marketLocalDate('US')})보다 미래이므로 시그널을 표시하지 않습니다.`
          : `스냅샷 날짜 ${snapshot.as_of}이(가) 미국 시장의 가장 최근 완료 세션 기준일(${assessment.expectedDate})보다 오래되어 시그널을 표시하지 않습니다.`;
      snapshotMeta.hidden = false;
      for (const strategy of strategies) displayStrategy(documentRef, strategy.key, strategy.count, strategy.state, strategy.results, snapshot, currency, isFresh, heldTickers);
      setStatus(status, isFresh ? '스냅샷을 불러왔습니다. 아래에서 기준일과 출처 정보를 확인하세요.' : '스냅샷이 오래되어 모든 시그널 행을 표시하지 않았습니다.', isFresh ? 'success' : 'error');
    } catch (error) {
      if (sequence !== requestSequence) return;
      clearRenderedData();
      if (error instanceof DashboardError && error.code === 'unauthorized') {
        client.clear();
        syncAuth();
      }
      setStatus(status, friendlyMessage(error), 'error');
    } finally {
      if (sequence === requestSequence) {
        activeController = null;
        refreshButton.disabled = !client.isAuthenticated();
      }
    }
  };

  const onSubmit = async (event) => {
    event.preventDefault();
    if (loginPending) return;
    loginPending = true;
    const username = usernameInput.value.trim();
    let password = passwordInput.value;
    passwordInput.value = '';
    loginButton.disabled = true;
    if (username !== 'owner') {
      usernameInput.value = '';
      setStatus(status, '아이디는 owner만 사용할 수 있습니다. 아이디와 비밀번호를 다시 입력해 주세요.', 'error');
      loginPending = false;
      loginButton.disabled = false;
      return;
    }
    setStatus(status, '로그인 중…', 'loading');
    const attempt = client.login(password);
    password = '';
    try {
      await attempt;
      syncAuth();
      setStatus(status, '로그인했습니다. 비공개 스냅샷을 자동으로 요청합니다.', 'success');
      await refresh();
    } catch (error) {
      usernameInput.value = '';
      passwordInput.value = '';
      setStatus(status, friendlyMessage(error), 'error');
    } finally {
      loginPending = false;
      passwordInput.value = '';
      loginButton.disabled = client.isAuthenticated();
    }
  };

  const onSignOut = () => {
    requestSequence += 1;
    if (activeController) activeController.abort();
    activeController = null;
    client.clear();
    clearRenderedData();
    syncAuth();
    setStatus(status, '로그아웃했으며 표시된 스냅샷을 지웠습니다.', 'info');
  };

  const onAuthChange = (event) => {
    syncAuth();
    if (event?.detail?.authenticated === false) {
      requestSequence += 1;
      if (activeController) activeController.abort();
      activeController = null;
      clearRenderedData();
      setStatus(status, '서버 세션이 만료되었습니다. 비공개 데이터를 불러오려면 다시 로그인하세요.', 'error');
    }
  };

  const onHeldTickersInput = () => {
    const strategy = strategies.find((item) => item.key === 'us-e');
    if (strategy && loadedSnapshot && loadedFreshness) {
      displayStrategy(documentRef, strategy.key, strategy.count, strategy.state, strategy.results, loadedSnapshot, loadedCurrency, loadedFreshness, heldTickers);
    }
  };

  form.addEventListener('submit', onSubmit);
  refreshButton.addEventListener('click', refresh);
  signoutButton.addEventListener('click', onSignOut);
  heldTickers?.addEventListener('input', onHeldTickersInput);
  globalThis.addEventListener?.('private-signals-auth-change', onAuthChange);
  globalThis.addEventListener?.('pagehide', () => {
    requestSequence += 1;
    if (activeController) activeController.abort();
    activeController = null;
    client.clear();
    clearRenderedData();
  }, { once: true });
  syncAuth();
  return { refresh, signOut: onSignOut, destroy() { onSignOut(); form.removeEventListener('submit', onSubmit); refreshButton.removeEventListener('click', refresh); signoutButton.removeEventListener('click', onSignOut); heldTickers?.removeEventListener('input', onHeldTickersInput); } };
}

if (typeof document !== 'undefined' && document.getElementById('login-form')) mountDashboard();
