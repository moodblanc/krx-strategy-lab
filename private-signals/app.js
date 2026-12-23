import { assessMarketDataFreshness } from './freshness.js';
import {
  addPaperTrade, calculatePaperPositions, calculatePaperRealizedPnl, emptyPaperState, PaperTradingError,
  calculatePaperFirstBuyReturnPct, paperTrialStatus, readPaperState, startPaperTrial, writePaperState
} from './paper-trading.js';

export const WORKER_ORIGIN = 'https://krx-worker-password-prototype.dydgml5522.workers.dev';
export const SNAPSHOT_PATH = 'data/private-signals/us.json';
export const KR_SNAPSHOT_PATH = 'data/private-signals/kr.json';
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
export const US_STRATEGIES = Object.freeze([
  Object.freeze({ key: 'us-lowvol', pipelineKey: 'US MOM_LOWVOL', kind: 'MOM_LOWVOL', label: '저변동성 모멘텀' }),
  Object.freeze({ key: 'us-e', pipelineKey: 'US E', kind: 'E', label: '미국 E' }),
  Object.freeze({ key: 'us-topn', pipelineKey: 'US MOM_TOPN', kind: 'MOM_TOPN', label: '상대 모멘텀 Top-N' }),
  Object.freeze({ key: 'us-rsi14', pipelineKey: 'US RSI14_REVERSION', kind: 'RSI14_REVERSION', label: 'RSI14 평균회귀' }),
  Object.freeze({ key: 'us-mom121', pipelineKey: 'US MOM_12_1', kind: 'MOM_12_1', label: '12-1 모멘텀' })
]);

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
  if (Number(response?.status) === 429) throw safeError('quota-exceeded');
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
  for (const { pipelineKey, key, kind } of US_STRATEGIES) {
    const strategy = payload.strategies[pipelineKey];
    if (strategy === undefined || strategy === null) {
      strategies[key] = { state: 'missing', rows: [] };
      continue;
    }
    if (!isPlainObject(strategy)) {
      strategies[key] = { state: 'invalid', rows: [] };
      continue;
    }
    if (strategy.kind !== kind && (strategy.kind !== undefined || payload.schemaVersion === 2)) {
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

export function normalizeKoreanSnapshot(payload) {
  const invalid = () => { throw safeError('invalid-content'); };
  if (!isPlainObject(payload) || payload.schemaVersion !== 1 || payload.market !== 'KRX'
      || payload.mode !== 'signals-only' || payload.tradingEnabled !== false || !isIsoDate(payload.asOfDate)
      || !isPlainObject(payload.source) || !isPlainObject(payload.config) || !Array.isArray(payload.signals)
      || Object.hasOwn(payload, 'strategies')) invalid();
  const config = payload.config;
  if (config.strategyId !== 'EMA_MOM' || config.universe !== 'KRX 전체'
      || config.marketCapFloorKrw !== 200_000_000_000 || config.turnoverMode !== 'daily'
      || config.minTurnoverKrw !== 1_000_000_000 || config.maxHoldings !== 5
      || config.maxHoldingSessions !== 60 || config.entry?.emaFast !== 50 || config.entry?.emaSlow !== 200
      || config.entry?.momentumWindow !== 50 || config.entry?.mom50GreaterThan !== 0
      || config.exit?.rsi14GreaterThan !== 70 || config.exit?.emaCrossDown !== true) invalid();
  const actions = new Set(['BUY', 'SELL', 'HOLD']);
  const rows = payload.signals.map((row) => {
    if (!isPlainObject(row) || typeof row.ticker !== 'string' || !/^[A-Za-z0-9]{6}$/.test(row.ticker)
        || !['KOSPI', 'KOSDAQ'].includes(row.market) || !actions.has(row.action)
        || row.date !== payload.asOfDate || !Number.isFinite(row.close) || row.close <= 0
        || !Array.isArray(row.reasons) || row.reasons.some((reason) => typeof reason !== 'string')
        || typeof row.timing !== 'string') invalid();
    if (row.action !== 'SELL' && (!Number.isFinite(row.marketCapKrw) || row.marketCapKrw < config.marketCapFloorKrw
        || !Number.isFinite(row.turnoverKrw) || row.turnoverKrw < config.minTurnoverKrw)) invalid();
    for (const field of ['mom50Pct', 'rsi14', 'ema50', 'ema200', 'marketCapKrw', 'turnoverKrw']) {
      if (row[field] !== null && row[field] !== undefined && !Number.isFinite(row[field])) invalid();
    }
    return { ...row, reasons: row.reasons.slice(0, 8) };
  });
  return { schema_version: 1, market: 'KRX', as_of: payload.asOfDate, source: payload.source, config, rows };
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function decodeFilePayload(envelope) {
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
  return payload;
}

export function decodeFileEnvelope(envelope) {
  return normalizeSnapshot(decodeFilePayload(envelope));
}

function decodeUsSnapshotResponse(payload) {
  return isPlainObject(payload) && payload.type === 'file' ? decodeFileEnvelope(payload) : normalizeSnapshot(payload);
}

function decodeKoreanSnapshotResponse(payload) {
  const snapshot = isPlainObject(payload) && payload.type === 'file' ? decodeFilePayload(payload) : payload;
  return normalizeKoreanSnapshot(snapshot);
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

  const fetchPath = async (path, normalize, signal) => {
    const activeToken = getToken();
    if (!activeToken) throw safeError('unauthorized');
    try {
      const response = await postJson('/krx/file', { path }, activeToken, fetchImpl, signal);
      let payload;
      try { payload = await response.json(); } catch { throw safeError('invalid-content'); }
      return normalize(payload);
    } catch (error) {
      if (error instanceof DashboardError && error.code === 'unauthorized') clear();
      throw error;
    }
  };
  const fetchLatest = ({ signal } = {}) => fetchPath(SNAPSHOT_PATH, decodeUsSnapshotResponse, signal);
  const fetchKoreanLatest = ({ signal } = {}) => fetchPath(KR_SNAPSHOT_PATH, decodeKoreanSnapshotResponse, signal);
  const fetchFundamentals = async (params, { signal } = {}) => {
    const activeToken = getToken();
    if (!activeToken || !isPlainObject(params)) throw safeError(activeToken ? 'invalid-request' : 'unauthorized');
    try {
      const response = await postJson('/fundamentals', params, activeToken, fetchImpl, signal);
      let payload;
      try { payload = await response.json(); } catch { throw safeError('invalid-content'); }
      if (!isPlainObject(payload) || !['available', 'choices', 'not-found', 'no-data'].includes(payload.state)) {
        throw safeError('invalid-content');
      }
      return payload;
    } catch (error) {
      if (error instanceof DashboardError && error.code === 'unauthorized') clear();
      throw error;
    }
  };

  const clearForPageHide = () => clear();
  globalThis.addEventListener?.('pagehide', clearForPageHide, { once: true });
  return { login, fetchLatest, fetchKoreanLatest, fetchFundamentals, clear, getToken, isAuthenticated: () => Boolean(getToken()) };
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

const CANDIDATE_ACTIONS = new Set(['BUY', 'TARGET', 'HOLD']);
const ACTION_PRIORITY = { BUY: 0, TARGET: 1, HOLD: 2 };

function candidateRows(rows) {
  return rows.filter((row) => CANDIDATE_ACTIONS.has(scalarText(row.action).toUpperCase()));
}

export function selectOverlapRows(strategySections, selectedKeys = []) {
  const requested = new Set(selectedKeys);
  if ([...requested].some((key) => !US_STRATEGIES.some((strategy) => strategy.key === key))) {
    throw safeError('invalid-strategy-filter');
  }
  const selected = US_STRATEGIES.filter((strategy) => requested.has(strategy.key)).map((strategy) => strategy.key);
  const missingKeys = US_STRATEGIES
    .filter(({ key }) => !isPlainObject(strategySections?.[key]) || strategySections[key].state !== 'available')
    .map(({ key }) => key);
  if (missingKeys.length) return { rows: [], missingKeys };

  const byTicker = new Map();
  for (const strategy of US_STRATEGIES) {
    for (const row of candidateRows(strategySections[strategy.key].rows)) {
      const ticker = firstText(row, ['ticker', 'symbol', 'code']).toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/.test(ticker)) continue;
      let item = byTicker.get(ticker);
      if (!item) {
        item = { ticker, matches: {}, overlapCount: 0 };
        byTicker.set(ticker, item);
      }
      item.matches[strategy.key] = row;
    }
  }

  const rows = [...byTicker.values()].filter((item) => {
    item.overlapCount = Object.keys(item.matches).length;
    return selected.length
      ? selected.every((key) => Object.hasOwn(item.matches, key))
      : item.overlapCount >= 2;
  });
  const bestAction = (item) => Math.min(...US_STRATEGIES
    .filter(({ key }) => item.matches[key])
    .map(({ key }) => ACTION_PRIORITY[scalarText(item.matches[key].action).toUpperCase()] ?? 3));
  rows.sort((left, right) => right.overlapCount - left.overlapCount
    || bestAction(left) - bestAction(right)
    || left.ticker.localeCompare(right.ticker));
  return { rows, missingKeys: [] };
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

function renderSignals(documentRef, container, rows, currency, limit = MAX_RENDERED_SIGNALS, onPaperBuy = null) {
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
    const strategyName = firstText(row, ['strategyName']);
    if (strategyName) addTextElement(documentRef, card, 'p', 'signal-strategy', strategyName);
    // Keep all dynamic text on textContent; no remote content is parsed as markup.
    const details = [];
    const price = row.close ?? row.price;
    if (typeof price === 'number' && Number.isFinite(price)) {
      details.push(currency === 'KRW' ? `${Math.round(price).toLocaleString('ko-KR')}원` : `${currency ? `${currency} ` : ''}${price}`);
    }
    const signalDate = firstText(row, ['date', 'asOfDate', 'as_of', 'signal_date']);
    if (signalDate) details.push(`기준일: ${signalDate}`);
    const reasons = listText(row.reasons ?? row.basis ?? row.reason);
    const timing = firstText(row, ['timing', 'next_step']);
    addTextElement(documentRef, card, 'p', 'signal-detail', details.length ? details.join(' · ') : '가격 및 시그널 날짜가 제공되지 않았습니다.');
    addTextElement(documentRef, card, 'p', 'signal-basis', reasons || '시그널별 근거가 제공되지 않았습니다.');
    if (timing) addTextElement(documentRef, card, 'p', 'signal-timing', `추천 타이밍: ${timing}`);
    if (onPaperBuy && ['BUY', 'TARGET'].includes(scalarText(row.action).toUpperCase())) {
      const actions = documentRef.createElement('div');
      actions.className = 'paper-action-row';
      const button = addTextElement(documentRef, actions, 'button', 'paper-action-button', '모의 매수');
      button.type = 'button';
      button.addEventListener('click', () => onPaperBuy(row));
      card.appendChild(actions);
    }
    fragment.appendChild(card);
  }
  if (displayedRows.length < rows.length) {
    addTextElement(documentRef, fragment, 'p', 'help-text', `제공된 시그널 ${rows.length}개 중 ${displayedRows.length}개를 표시합니다.`);
  }
  container.appendChild(fragment);
}

function renderOverlapCard(documentRef, item, currency) {
  const card = documentRef.createElement('article');
  card.className = 'signal-card overlap-card';
  const top = documentRef.createElement('div');
  top.className = 'signal-top';
  addTextElement(documentRef, top, 'span', 'signal-name', item.ticker);
  addTextElement(documentRef, top, 'span', 'overlap-badge', `${item.overlapCount}/${US_STRATEGIES.length} 전략`);
  card.appendChild(top);

  const matching = US_STRATEGIES.filter(({ key }) => item.matches[key]);
  const firstRow = item.matches[matching[0]?.key];
  const details = [];
  if (typeof firstRow?.close === 'number' && Number.isFinite(firstRow.close)) details.push(`${currency || 'USD'} ${firstRow.close}`);
  addTextElement(documentRef, card, 'p', 'signal-detail', details.join(' · ') || '현재 종가가 제공되지 않았습니다.');

  const chips = documentRef.createElement('div');
  chips.className = 'overlap-chips';
  for (const strategy of matching) {
    const row = item.matches[strategy.key];
    addTextElement(documentRef, chips, 'span', 'overlap-chip', `${strategy.label} · ${signalActionLabel(row.action)}`);
  }
  card.appendChild(chips);
  for (const strategy of matching) {
    const row = item.matches[strategy.key];
    const explanation = [listText(row.reasons), firstText(row, ['timing', 'next_step'])].filter(Boolean).join(' · ');
    if (explanation) addTextElement(documentRef, card, 'p', 'signal-basis', `${strategy.label}: ${explanation}`);
  }
  return card;
}

function renderOverlapResults(documentRef, container, selection, selectedKeys, currency, renderLimit = MAX_RENDERED_SIGNALS) {
  container.replaceChildren();
  const fragment = documentRef.createDocumentFragment();
  if (selection.missingKeys.length) {
    const labels = selection.missingKeys.map((key) => US_STRATEGIES.find((strategy) => strategy.key === key)?.label || key);
    addTextElement(documentRef, fragment, 'p', 'empty-state', `전략 데이터가 없거나 형식이 유효하지 않습니다: ${labels.join(' · ')}`);
    container.appendChild(fragment);
    container.hidden = false;
    return;
  }
  if (!selection.rows.length) {
    addTextElement(documentRef, fragment, 'p', 'empty-state', selectedKeys.length
      ? '선택한 모든 전략에 공통으로 포함된 종목이 없습니다.'
      : '현재 두 개 이상 전략에 공통으로 포함된 종목이 없습니다.');
    container.appendChild(fragment);
    container.hidden = false;
    return;
  }

  let rendered = 0;
  const groups = selectedKeys.length
    ? [{ count: selectedKeys.length, rows: selection.rows, title: '선택한 전략 모두 해당' }]
    : [5, 4, 3, 2].map((count) => ({
      count,
      rows: selection.rows.filter((item) => item.overlapCount === count),
      title: `${count}개 전략 겹침`
    }));
  for (const group of groups) {
    if (!group.rows.length) continue;
    const section = documentRef.createElement('section');
    section.className = 'overlap-group';
    addTextElement(documentRef, section, 'h3', 'overlap-group-title', `${group.title} · ${group.rows.length}개`);
    const list = documentRef.createElement('div');
    list.className = 'signal-list';
    const remaining = Math.max(0, renderLimit - rendered);
    const rowsToRender = group.rows.slice(0, remaining);
    for (const item of rowsToRender) list.appendChild(renderOverlapCard(documentRef, item, currency));
    rendered += rowsToRender.length;
    if (rowsToRender.length) section.appendChild(list);
    fragment.appendChild(section);
  }
  if (rendered < selection.rows.length) {
    addTextElement(documentRef, fragment, 'p', 'help-text', `일치 종목 ${selection.rows.length}개 중 ${rendered}개를 표시합니다.`);
    const loadMore = addTextElement(documentRef, fragment, 'button', 'button-secondary', `더 보기 · 남은 ${selection.rows.length - rendered}개`);
    loadMore.type = 'button';
    loadMore.addEventListener('click', () => renderOverlapResults(
      documentRef, container, selection, selectedKeys, currency, renderLimit + MAX_RENDERED_SIGNALS
    ));
  }
  container.appendChild(fragment);
  container.hidden = false;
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

export function assessSignalFreshness(usSnapshot, krSnapshot, now = new Date()) {
  const assess = (snapshot, market) => {
    const result = assessMarketDataFreshness(snapshot?.as_of, market, now);
    return { ...result, current: Boolean(snapshot) && result.current && snapshot.as_of <= marketLocalDate(market, now) };
  };
  const us = assess(usSnapshot, 'US');
  const kr = assess(krSnapshot, 'KRX');
  return { us, kr, signalsVisible: us.current && kr.current };
}

function displayOverlap(documentRef, snapshot, currency, isFresh, strategyFilters, clearFilters, overlapCount, overlapState, overlapResults, strategyControls) {
  overlapResults.replaceChildren();
  overlapResults.hidden = true;
  if (!isFresh) {
    overlapCount.textContent = '표시 안 함';
    overlapCount.dataset.state = 'warning';
    strategyFilters.disabled = true;
    clearFilters.disabled = true;
    setStatus(overlapState, '한국 또는 미국 데이터가 오래되었거나 조회되지 않아 양쪽 시그널을 숨겼습니다.', 'error');
    return;
  }

  for (const control of strategyControls) {
    const section = snapshot.strategies[control.key];
    if (section.state === 'available') {
      const count = candidateRows(section.rows).length;
      control.count.textContent = `${count} 후보`;
      control.count.dataset.state = count ? 'success' : 'neutral';
    } else {
      control.count.textContent = section.state === 'missing' ? '누락' : '오류';
      control.count.dataset.state = 'warning';
    }
  }
  const selection = selectOverlapRows(snapshot.strategies, strategyControls.filter(({ input }) => input.checked).map(({ key }) => key));
  if (selection.missingKeys.length) {
    overlapCount.textContent = '전략 데이터 부족';
    overlapCount.dataset.state = 'warning';
    strategyFilters.disabled = true;
    clearFilters.disabled = true;
    setStatus(overlapState, '다섯 전략을 모두 검증하지 못해 겹침 결과를 숨깁니다.', 'error');
    renderOverlapResults(documentRef, overlapResults, selection, [], currency);
    return;
  }

  strategyFilters.disabled = false;
  clearFilters.disabled = false;
  overlapCount.textContent = `${selection.rows.length}개 종목`;
  overlapCount.dataset.state = selection.rows.length ? 'success' : 'neutral';
  const selected = strategyControls.filter(({ input }) => input.checked).map(({ key }) => key);
  if (!selected.length) {
    setStatus(overlapState, '전체 보기에서는 두 개 이상 전략에 공통으로 포함된 종목만 표시합니다.', 'info');
  } else if (selected.length === 1) {
    const label = US_STRATEGIES.find((strategy) => strategy.key === selected[0])?.label || selected[0];
    setStatus(overlapState, `${label} 후보만 표시합니다.`, 'info');
  } else {
    setStatus(overlapState, `선택한 ${selected.length}개 전략 모두에 해당하는 종목만 표시합니다.`, 'info');
  }
  renderOverlapResults(documentRef, overlapResults, selection, selected, currency);
}

function displayConditionalSales(documentRef, snapshot, currency, isFresh, heldTickers, stateElement, resultsElement) {
  resultsElement.replaceChildren();
  resultsElement.hidden = true;
  if (!isFresh) {
    setStatus(stateElement, '한국과 미국 스냅샷이 모두 최신일 때 확인할 수 있습니다.', 'warning');
    return;
  }
  const tickers = new Set(String(heldTickers?.value || '').toUpperCase().split(/[\s,;]+/).filter(Boolean));
  if (!tickers.size) {
    setStatus(stateElement, '조건부 매도는 계좌 보유를 뜻하지 않습니다. 실제 보유 티커를 입력하면 일치하는 신호만 표시합니다.', 'info');
    return;
  }
  const sellRows = [];
  for (const strategy of US_STRATEGIES) {
    const section = snapshot.strategies[strategy.key];
    if (section.state !== 'available') continue;
    for (const row of section.rows) {
      if (scalarText(row.action).toUpperCase() !== 'SELL') continue;
      if (!tickers.has(firstText(row, ['ticker', 'symbol', 'code']).toUpperCase())) continue;
      sellRows.push({ ...row, strategyName: strategy.label });
    }
  }
  if (!sellRows.length) {
    setStatus(stateElement, '입력한 보유 티커와 일치하는 전략별 조건부 매도 신호가 없습니다.', 'info');
    return;
  }
  setStatus(stateElement, `입력 티커와 일치하는 조건부 매도 ${sellRows.length}개를 표시합니다.`, 'success');
  renderSignals(documentRef, resultsElement, sellRows, currency);
  resultsElement.hidden = false;
}

function displayKoreanConditionalSales(documentRef, snapshot, isFresh, heldTickers, stateElement, resultsElement) {
  resultsElement.replaceChildren();
  resultsElement.hidden = true;
  if (!isFresh) {
    setStatus(stateElement, '한국과 미국 스냅샷이 모두 최신일 때 확인할 수 있습니다.', 'warning');
    return;
  }
  const tickers = new Set(String(heldTickers?.value || '').toUpperCase().split(/[\s,;]+/).filter(Boolean));
  if (!tickers.size) {
    setStatus(stateElement, '매도 조건은 실제 보유를 뜻하지 않습니다. 보유 중인 6자리 종목코드를 입력하면 일치 항목만 표시합니다.', 'info');
    return;
  }
  const sellRows = snapshot.rows.filter((row) => row.action === 'SELL' && tickers.has(row.ticker.toUpperCase()));
  if (!sellRows.length) {
    setStatus(stateElement, '입력한 보유 종목코드와 일치하는 EMA/MOM 매도 조건이 없습니다.', 'info');
    return;
  }
  setStatus(stateElement, `입력한 보유 종목코드와 일치하는 조건부 매도 ${sellRows.length}개입니다.`, 'success');
  renderSignals(documentRef, resultsElement, sellRows, 'KRW');
  resultsElement.hidden = false;
}

function displayKoreanSnapshot(documentRef, snapshot, isFresh, assessment, elements, signalsVisible) {
  const { freshness, asOf, sourceBasis, freshnessNote, signalCount, signalState, signalResults,
    heldTickers, conditionalSellState, conditionalSellResults } = elements;
  const futureDated = snapshot.as_of > marketLocalDate('KRX');
  freshness.textContent = isFresh ? '최신' : '오래됨 — 시그널 표시 안 함';
  freshness.dataset.state = isFresh ? 'success' : 'warning';
  asOf.textContent = `스냅샷 기준일: ${snapshot.as_of}`;
  sourceBasis.textContent = renderSourceBasis(documentRef, snapshot.source);
  freshnessNote.textContent = isFresh
    ? `이번 신호의 종가 기준일은 ${snapshot.as_of}입니다. 표시 기준일을 충족한 스냅샷의 신호만 보여줍니다.`
    : futureDated
      ? `스냅샷 날짜 ${snapshot.as_of}이(가) 한국 시장 날짜(${marketLocalDate('KRX')})보다 미래이므로 신호를 표시하지 않습니다.`
      : `스냅샷 날짜 ${snapshot.as_of}이(가) 표시 기준일(${assessment.expectedDate})보다 오래되어 신호를 표시하지 않습니다.`;
  signalResults.replaceChildren();
  signalResults.hidden = true;
  conditionalSellResults.replaceChildren();
  conditionalSellResults.hidden = true;
  if (!signalsVisible) {
    signalCount.textContent = '표시 안 함';
    signalCount.dataset.state = 'warning';
    setStatus(signalState, '한국 또는 미국 데이터가 오래되었거나 조회되지 않아 양쪽 시그널을 숨겼습니다.', 'error');
    setStatus(conditionalSellState, '한국과 미국 스냅샷이 모두 최신일 때 확인할 수 있습니다.', 'warning');
    return;
  }
  const candidates = snapshot.rows.filter((row) => row.action === 'BUY' || row.action === 'HOLD');
  const buys = candidates.filter((row) => row.action === 'BUY').length;
  const holds = candidates.length - buys;
  const sells = snapshot.rows.filter((row) => row.action === 'SELL').length;
  signalCount.textContent = `매수 ${buys} · 보유 ${holds} · 매도 조건 ${sells}`;
  signalCount.dataset.state = candidates.length ? 'success' : 'neutral';
  if (candidates.length) {
    setStatus(signalState, '검증된 EMA50/200 + MOM50 후보입니다. 종가 기준이며 주문은 실행되지 않습니다.', 'success');
    renderSignals(documentRef, signalResults, candidates, 'KRW');
    signalResults.hidden = false;
  } else {
    setStatus(signalState, '이 기준일에 표시할 매수 후보 또는 보유 조건 유지 종목이 없습니다.', 'info');
  }
  displayKoreanConditionalSales(documentRef, snapshot, signalsVisible, heldTickers, conditionalSellState, conditionalSellResults);
}

const PAPER_STRATEGY_LABELS = Object.freeze({
  'us-lowvol': '미국 저변동성 모멘텀',
  'us-e': '미국 E',
  'us-topn': '상대 모멘텀 Top-N',
  'us-rsi14': 'RSI14 평균회귀',
  'us-mom121': '12-1 모멘텀',
  EMA_MOM: 'EMA50/200 + MOM50'
});

function paperCurrency(market) { return market === 'KR' ? 'KRW' : 'USD'; }

function paperPriceText(price, currency) {
  if (!Number.isFinite(price) || price <= 0) return '';
  return currency === 'KRW'
    ? `${Math.round(price).toLocaleString('ko-KR')}원`
    : `USD ${price.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
}

function paperPnlText(value, currency) {
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '−' : value > 0 ? '+' : '';
  const amount = Math.abs(value);
  return currency === 'KRW'
    ? `${sign}${Math.round(amount).toLocaleString('ko-KR')}원`
    : `${sign}USD ${amount.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
}

function paperReturnText(value) {
  if (!Number.isFinite(value)) return '미표시';
  const sign = value < 0 ? '−' : value > 0 ? '+' : '';
  return `${sign}${Math.abs(value).toFixed(1)}%`;
}

function addPaperSummaryMetric(documentRef, parent, label, value, state = 'neutral') {
  const metric = documentRef.createElement('div');
  metric.className = 'paper-summary-metric';
  addTextElement(documentRef, metric, 'span', 'paper-summary-label', label);
  const valueElement = addTextElement(documentRef, metric, 'strong', 'paper-summary-value', value);
  valueElement.dataset.state = state;
  parent.appendChild(metric);
}

export function renderPaperPortfolioSummary(documentRef, container, trades, quoteFor, marketSources = {}) {
  container.replaceChildren();
  addTextElement(documentRef, container, 'p', 'help-text paper-summary-note',
    '현금·시작자본은 장부에 없어 총자산이 아닌 보유 평가액을 표시합니다. USD와 KRW는 합산하지 않고 통화별로 따로 표시하며, 평가손익은 열린 보유의 평균 매입가 기준입니다.');

  const positions = calculatePaperPositions(trades || []);
  for (const market of ['US', 'KR']) {
    const currency = paperCurrency(market);
    const source = marketSources[market] || {};
    const openPositions = positions.filter((position) => position.market === market);
    const quotes = openPositions.map((position) => ({ position, quote: quoteFor(position) }));
    const quoteDates = quotes.map(({ quote }) => quote?.date || '');
    const datesMatch = quoteDates.length > 0 && quoteDates.every(Boolean)
      && new Set(quoteDates).size === 1 && (!source.date || quoteDates.every((date) => date === source.date));
    const issue = quotes.find(({ quote }) => quote?.state !== 'available')?.quote;
    const canValue = openPositions.length > 0 && source.fresh === true && datesMatch
      && quotes.every(({ quote }) => quote?.state === 'available');
    const card = documentRef.createElement('article');
    card.className = 'paper-performance-card paper-summary-card';
    const header = documentRef.createElement('div');
    header.className = 'paper-summary-head';
    addTextElement(documentRef, header, 'strong', '', market === 'KR' ? '한국 · KRW' : '미국 · USD');
    const status = openPositions.length === 0
      ? source.fresh === true ? '보유 없음' : source.date ? '자료 오래됨' : '시세 대기'
      : canValue ? '평가 가능' : '계산 보류';
    const statusElement = addTextElement(documentRef, header, 'span', 'paper-summary-status', status);
    statusElement.dataset.state = canValue || (!openPositions.length && source.fresh === true) ? 'success' : 'warning';
    card.appendChild(header);

    let valueText = '보유 없음';
    let pnlText = '—';
    let dailyText = '—';
    let pnlState = 'neutral';
    let dailyState = 'neutral';
    let reason = '';
    if (openPositions.length && canValue) {
      const value = quotes.reduce((sum, { position, quote }) => sum + quote.price * position.quantity, 0);
      const cost = openPositions.reduce((sum, position) => sum + position.averageCost * position.quantity, 0);
      const pnl = value - cost;
      const returnPct = cost > 0 ? pnl / cost * 100 : null;
      if (Number.isFinite(value) && Number.isFinite(pnl) && Number.isFinite(returnPct)) {
        valueText = paperPriceText(value, currency);
        pnlText = `${paperPnlText(pnl, currency)} · ${paperReturnText(returnPct)}`;
        pnlState = pnl > 0 ? 'success' : pnl < 0 ? 'warning' : 'neutral';
        if (quotes.every(({ quote }) => Number.isFinite(quote.previousClose) && quote.previousClose > 0)) {
          const daily = quotes.reduce((sum, { position, quote }) => sum
            + (quote.price - quote.previousClose) * position.quantity, 0);
          dailyText = paperPnlText(daily, currency);
          dailyState = daily > 0 ? 'success' : daily < 0 ? 'warning' : 'neutral';
        } else {
          dailyText = '미표시 · 전일 종가 미제공';
          dailyState = 'warning';
          reason = '전일 종가가 제공되지 않아 최근 거래일 손익은 계산하지 않았습니다.';
        }
      } else {
        valueText = pnlText = dailyText = '미표시';
        pnlState = dailyState = 'warning';
        reason = '유효하지 않은 수치가 있어 평가손익을 표시하지 않았습니다.';
      }
    } else if (openPositions.length) {
      valueText = pnlText = dailyText = '미표시';
      pnlState = dailyState = 'warning';
      if (source.fresh !== true || issue?.state === 'stale') reason = '시세가 오래됨 · 평가손익을 계산하지 않았습니다.';
      else if (issue?.state === 'conflict') reason = '전략 간 가격이 일치하지 않아 평가손익을 계산하지 않았습니다.';
      else if (issue?.state === 'missing') reason = '최신 스냅샷에 일부 보유 가격이 없음 · 평가손익을 계산하지 않았습니다.';
      else reason = '최신 시세 또는 일치하는 기준일을 확인할 수 없어 평가손익을 계산하지 않았습니다.';
    } else if (source.fresh !== true && source.date) {
      reason = '시세가 오래되었지만 열린 보유가 없어 평가손익은 표시하지 않습니다.';
    }

    const metrics = documentRef.createElement('div');
    metrics.className = 'paper-summary-metrics';
    addPaperSummaryMetric(documentRef, metrics, '보유 평가액', valueText,
      openPositions.length && !canValue ? 'warning' : 'neutral');
    addPaperSummaryMetric(documentRef, metrics, '평가손익', pnlText, pnlState);
    addPaperSummaryMetric(documentRef, metrics, '최근 거래일 손익', dailyText, dailyState);
    const realized = calculatePaperRealizedPnl(trades || [], market);
    addPaperSummaryMetric(documentRef, metrics, '실현손익', paperPnlText(realized, currency),
      realized > 0 ? 'success' : realized < 0 ? 'warning' : 'neutral');
    card.appendChild(metrics);

    const date = source.date || (datesMatch ? quoteDates[0] : '');
    addTextElement(documentRef, card, 'p', 'paper-summary-date', date
      ? `데이터 기준일 ${date}${source.fresh === false ? ' · 오래됨' : ''}` : '데이터 기준일 확인 불가');
    if (reason) addTextElement(documentRef, card, 'p', 'paper-summary-reason', reason);
    container.appendChild(card);
  }
}

export function collectPaperRecommendations(usSnapshot, usFresh, krSnapshot, krFresh) {
  const us = [];
  const kr = [];
  if (!usFresh || !krFresh || !usSnapshot || !krSnapshot) return { us, kr };
  if (usFresh && usSnapshot) {
    for (const strategy of US_STRATEGIES) {
      const section = usSnapshot.strategies[strategy.key];
      if (section?.state !== 'available') continue;
      for (const row of section.rows) {
        const action = scalarText(row.action).toUpperCase();
        if (!['BUY', 'TARGET'].includes(action)) continue;
        const ticker = firstText(row, ['ticker', 'symbol', 'code']).toUpperCase();
        const price = row.close ?? row.price;
        if (!ticker || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue;
        us.push({
          market: 'US', ticker, strategyKey: strategy.key, strategyLabel: strategy.label,
          action, price, currency: scalarText(usSnapshot.source?.currency, 12) || 'USD',
          signalDate: usSnapshot.as_of, timing: firstText(row, ['timing', 'next_step'])
        });
      }
    }
  }
  if (krFresh && krSnapshot) {
    for (const row of krSnapshot.rows) {
      if (row.action !== 'BUY') continue;
      kr.push({
        market: 'KR', ticker: row.ticker, strategyKey: 'EMA_MOM',
        strategyLabel: PAPER_STRATEGY_LABELS.EMA_MOM, action: 'BUY',
        price: row.close, currency: 'KRW', signalDate: row.date,
        timing: scalarText(row.timing)
      });
    }
  }
  return { us, kr };
}

function renderPaperRecommendations(documentRef, container, market, items, canTrade, onBuy, unavailable = false) {
  container.replaceChildren();
  addTextElement(documentRef, container, 'h4', 'paper-market-title', market === 'KR' ? '한국 · EMA/MOM' : '미국 · 5개 전략');
  if (unavailable) {
    addTextElement(documentRef, container, 'p', 'empty-state', '한국과 미국 스냅샷이 모두 최신일 때 진입 후보를 표시합니다.');
    return;
  }
  if (!items.length) {
    addTextElement(documentRef, container, 'p', 'empty-state', '현재 표시할 매수 또는 리밸런싱 후보가 없습니다.');
    return;
  }
  const list = documentRef.createElement('div');
  list.className = 'paper-card-list';
  for (const item of items) {
    const card = documentRef.createElement('article');
    card.className = 'paper-card';
    const top = documentRef.createElement('div');
    top.className = 'signal-top';
    addTextElement(documentRef, top, 'span', 'signal-name', item.ticker);
    addTextElement(documentRef, top, 'span', 'signal-action', item.action === 'TARGET' ? '목표 편입' : '매수 후보');
    card.appendChild(top);
    addTextElement(documentRef, card, 'p', 'signal-strategy', item.strategyLabel);
    addTextElement(documentRef, card, 'p', 'signal-detail', `${paperPriceText(item.price, item.currency)} · 신호 기준일 ${item.signalDate}`);
    addTextElement(documentRef, card, 'p', 'signal-timing', `추천 타이밍: ${item.timing || '전략별 진입 시점을 확인하세요.'}`);
    const actionRow = documentRef.createElement('div');
    actionRow.className = 'paper-action-row';
    const button = addTextElement(documentRef, actionRow, 'button', 'paper-action-button', '모의 매수 기록');
    button.type = 'button';
    button.disabled = !canTrade;
    button.addEventListener('click', () => onBuy(item));
    card.appendChild(actionRow);
    list.appendChild(card);
  }
  container.appendChild(list);
}

function formatPaperDate(value, withTime = false) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '날짜 없음';
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {})
  }).format(date);
}

function renderPaperPositions(documentRef, container, state, canTrade, quoteFor, onSell) {
  container.replaceChildren();
  const positions = calculatePaperPositions(state?.trades || []);
  if (!positions.length) {
    addTextElement(documentRef, container, 'p', 'empty-state', '아직 열린 모의 포지션이 없습니다.');
    return;
  }
  const list = documentRef.createElement('div');
  list.className = 'paper-card-list';
  for (const position of positions) {
    const card = documentRef.createElement('article');
    card.className = 'paper-card';
    const top = documentRef.createElement('div');
    top.className = 'signal-top';
    addTextElement(documentRef, top, 'span', 'signal-name', position.ticker);
    addTextElement(documentRef, top, 'span', 'signal-action', `${position.market === 'KR' ? '한국' : '미국'} · ${position.quantity.toLocaleString()}주`);
    card.appendChild(top);
    addTextElement(documentRef, card, 'p', 'signal-strategy', PAPER_STRATEGY_LABELS[position.strategyKey] || position.strategyKey);
    const currency = paperCurrency(position.market);
    addTextElement(documentRef, card, 'p', 'signal-detail', `평균 모의 매입가 ${paperPriceText(position.averageCost, currency)} · 실현 손익 ${paperPnlText(position.realizedPnl, currency)}`);
    const entryDate = position.firstBuyAt ? formatPaperDate(position.firstBuyAt) : '날짜 없음';
    const entryPrice = paperPriceText(position.firstBuyPrice, currency) || '가격 없음';
    addTextElement(documentRef, card, 'p', 'paper-entry-detail', `최초 매수일 ${entryDate} · 최초 매수가 ${entryPrice}`);
    const quoteState = quoteFor(position);
    const quote = quoteState?.state === 'available' ? quoteState : null;
    if (quote) {
      const returnPct = calculatePaperFirstBuyReturnPct(position.firstBuyPrice, quote.price);
      const returnCard = documentRef.createElement('div');
      returnCard.className = 'paper-return-card';
      addTextElement(documentRef, returnCard, 'span', 'paper-return-label', '최초 매수가 대비');
      const returnValue = addTextElement(documentRef, returnCard, 'strong', 'paper-return-value', paperReturnText(returnPct));
      returnValue.dataset.state = returnPct === null ? 'neutral' : returnPct > 0 ? 'success' : returnPct < 0 ? 'warning' : 'neutral';
      card.appendChild(returnCard);
      if (returnPct === null) addTextElement(documentRef, card, 'p', 'paper-return-unavailable', '최초 매수 기록을 확인할 수 없어 수익률을 계산하지 않았습니다.');
      const sourceLabel = position.market === 'US' ? '미국 무료 SIP 최신 완료 일봉(장 마감 30분 후)' : '최신 검증 KRX 종가';
      const unrealized = (quote.price - position.averageCost) * position.quantity;
      addTextElement(documentRef, card, 'p', 'signal-detail', `${sourceLabel} ${paperPriceText(quote.price, currency)} · 평균단가 기준 평가 손익 ${paperPnlText(unrealized, currency)} · 기준일 ${quote.date}`);
      if (quote.action === 'SELL') addTextElement(documentRef, card, 'p', 'signal-timing', `현재 전략 매도 조건: ${quote.timing || '매도 신호'}`);
    } else {
      const marketLabel = position.market === 'US' ? '미국' : '한국';
      const unavailableMessage = quoteState?.state === 'stale'
        ? `${marketLabel} 시세가 오래됨${quoteState.date ? ` · 마지막 스냅샷 ${quoteState.date}` : ''} · 수익률 미표시`
        : quoteState?.state === 'conflict'
          ? `${marketLabel} 전략 간 최신 가격이 일치하지 않아 수익률 미표시`
          : quoteState?.state === 'missing'
            ? `최신 ${marketLabel} 스냅샷에 이 보유 종목의 가격이 없어 수익률 미표시`
            : `최신 ${marketLabel} 시세를 불러오지 못해 수익률 미표시`;
      addTextElement(documentRef, card, 'p', 'paper-return-unavailable', unavailableMessage);
    }
    const actionRow = documentRef.createElement('div');
    actionRow.className = 'paper-action-row';
    const button = addTextElement(documentRef, actionRow, 'button', 'paper-action-button paper-sell-button', '모의 매도 기록');
    button.type = 'button';
    button.disabled = !canTrade;
    button.addEventListener('click', () => onSell({
      market: position.market, ticker: position.ticker, strategyKey: position.strategyKey,
      strategyLabel: PAPER_STRATEGY_LABELS[position.strategyKey] || position.strategyKey,
      signalDate: quote?.date || quoteState?.date || marketLocalDate(position.market),
      timing: quote?.timing || '', referencePrice: quote?.price ?? null, quantity: position.quantity
    }));
    card.appendChild(actionRow);
    list.appendChild(card);
  }
  container.appendChild(list);
}

export function renderPaperHistory(documentRef, container, trades, visibleCount = 50, onMore = () => {}) {
  container.replaceChildren();
  if (!trades.length) {
    addTextElement(documentRef, container, 'p', 'empty-state', '아직 기록된 모의 거래가 없습니다.');
    return;
  }
  const list = documentRef.createElement('div');
  list.className = 'paper-card-list';
  const safeVisibleCount = Math.max(1, Math.floor(Number(visibleCount) || 50));
  const recentTrades = [...trades].reverse();
  for (const trade of recentTrades.slice(0, safeVisibleCount)) {
    const card = documentRef.createElement('article');
    card.className = 'paper-history-row';
    const currency = paperCurrency(trade.market);
    const title = `${trade.side === 'BUY' ? '모의 매수' : '모의 매도'} · ${trade.ticker}`;
    addTextElement(documentRef, card, 'strong', 'paper-history-title', title);
    addTextElement(documentRef, card, 'span', 'paper-history-detail', `${trade.market === 'KR' ? '한국' : '미국'} · ${PAPER_STRATEGY_LABELS[trade.strategyKey] || trade.strategyKey} · ${trade.quantity.toLocaleString()}주 × ${paperPriceText(trade.price, currency)}`);
    addTextElement(documentRef, card, 'span', 'paper-history-detail', `${formatPaperDate(trade.recordedAt, true)} · 신호 기준일 ${trade.signalDate}`);
    list.appendChild(card);
  }
  container.appendChild(list);
  if (recentTrades.length > safeVisibleCount) {
    const more = addTextElement(documentRef, container, 'button', 'paper-history-more',
      `오래된 기록 ${Math.min(50, recentTrades.length - safeVisibleCount)}건 더 보기`);
    more.type = 'button';
    more.addEventListener('click', onMore);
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

function fundamentalErrorMessage(error) {
  const messages = {
    'quota-exceeded': 'OpenDART 요청 한도에 도달했습니다. 추가 조회를 중단했습니다.',
    'credential-unavailable': 'OpenDART 인증키를 사용할 수 없습니다. Worker 비밀변수 설정을 확인하세요.',
    'service-unavailable': 'OpenDART 점검 또는 서비스 중입니다. 잠시 후 다시 확인하세요.',
    'upstream-unavailable': 'OpenDART 자료를 불러오지 못했습니다. 잠시 후 다시 시도하세요.',
    network: '인증 Worker에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.',
    'invalid-content': 'OpenDART 응답 형식이 올바르지 않아 표시하지 않았습니다.',
    unauthorized: '세션이 만료되었습니다. 다시 로그인하세요.',
    forbidden: '서버가 이 페이지의 출처 또는 요청을 거부했습니다.'
  };
  return messages[error?.code] || '기본정보 조회를 완료하지 못했습니다.';
}

function renderFundamentalOutput(documentRef, container, payload) {
  container.replaceChildren();
  const companyName = typeof payload.company?.name === 'string' ? payload.company.name.slice(0, 120) : '회사명 확인 불가';
  const stockCode = typeof payload.company?.stockCode === 'string' && /^\d{6}$/.test(payload.company.stockCode)
    ? payload.company.stockCode : '';
  addTextElement(documentRef, container, 'h3', 'fundamental-company', stockCode ? `${companyName} · ${stockCode}` : companyName);
  const period = isPlainObject(payload.period) ? payload.period : {};
  const periodParts = [
    typeof period.label === 'string' ? period.label : '',
    typeof period.fsLabel === 'string' ? period.fsLabel : '',
    typeof period.basis === 'string' ? period.basis : ''
  ].filter(Boolean);
  addTextElement(documentRef, container, 'p', 'fundamental-report-meta', periodParts.join(' · ') || '보고기간 및 재무제표 기준 확인 불가');

  const metrics = documentRef.createElement('div');
  metrics.className = 'fundamental-metrics';
  const entries = Array.isArray(payload.metrics) ? payload.metrics.slice(0, 10) : [];
  for (const item of entries) {
    if (!isPlainObject(item)) continue;
    const card = documentRef.createElement('article');
    card.className = 'fundamental-metric';
    addTextElement(documentRef, card, 'span', '', typeof item.label === 'string' ? item.label.slice(0, 80) : '재무 항목');
    const amount = typeof item.current === 'string' && item.current.length <= 40
      && (/^[-+]?[\d,]+(?:\.\d+)?$/.test(item.current) || /^\([\d,]+(?:\.\d+)?\)$/.test(item.current))
      ? `${item.current}${typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency) ? ` ${item.currency}` : ''}`
      : 'OpenDART 자료 없음';
    addTextElement(documentRef, card, 'strong', '', amount);
    if (typeof item.previous === 'string' && item.previous.length <= 40) {
      const previous = `${item.previous}${typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency) ? ` ${item.currency}` : ''}`;
      addTextElement(documentRef, card, 'small', 'fundamental-detail', `전기 비교: ${previous}`);
    }
    if (typeof item.account === 'string' && item.account.length <= 120) {
      addTextElement(documentRef, card, 'small', 'fundamental-detail', `공시 계정: ${item.account}`);
    }
    metrics.appendChild(card);
  }
  container.appendChild(metrics);

  const sourceURL = typeof payload.source?.url === 'string' ? payload.source.url : '';
  try {
    const parsedURL = new URL(sourceURL);
    if (parsedURL.protocol === 'https:' && ['dart.fss.or.kr', 'opendart.fss.or.kr'].includes(parsedURL.hostname)) {
      const link = addTextElement(documentRef, container, 'a', 'fundamental-source-link', 'OpenDART 공시 원문');
      link.href = parsedURL.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  } catch { /* An invalid upstream source link is omitted. */ }
}

export function mountDashboard(documentRef = globalThis.document, client = createPrivateSignalsClient(), paperStorageOverride = null) {
  const $ = (id) => documentRef.getElementById(id);
  const pageTitle = $('page-title');
  const marketTabUS = $('market-tab-us');
  const marketTabKR = $('market-tab-kr');
  const marketPanelUS = $('market-panel-us');
  const marketPanelKR = $('market-panel-kr');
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
  const strategyFilters = $('strategy-filters');
  const clearFiltersButton = $('clear-filters');
  const overlapCount = $('overlap-count');
  const overlapState = $('overlap-state');
  const overlapResults = $('overlap-results');
  const conditionalSellState = $('conditional-sell-state');
  const conditionalSellResults = $('conditional-sell-results');
  const krFreshness = $('kr-freshness');
  const krAsOf = $('kr-as-of');
  const krSourceBasis = $('kr-source-basis');
  const krFreshnessNote = $('kr-freshness-note');
  const krSignalCount = $('kr-signal-count');
  const krSignalState = $('kr-signal-state');
  const krSignalResults = $('kr-signal-results');
  const krHeldTickers = $('kr-held-tickers');
  const krConditionalSellState = $('kr-conditional-sell-state');
  const krConditionalSellResults = $('kr-conditional-sell-results');
  const paperPanel = $('paper-panel');
  const paperStatusPill = $('paper-status-pill');
  const paperPeriod = $('paper-period');
  const paperStateLabel = $('paper-state');
  const paperPerformance = $('paper-performance');
  const paperStartButton = $('paper-start-button');
  const paperUSRecommendations = $('paper-us-recommendations');
  const paperKRRecommendations = $('paper-kr-recommendations');
  const paperPositions = $('paper-positions');
  const paperHistory = $('paper-history');
  const paperTradeDialog = $('paper-trade-dialog');
  const paperDialogTitle = $('paper-dialog-title');
  const paperDialogContext = $('paper-dialog-context');
  const paperQuantity = $('paper-quantity');
  const paperPrice = $('paper-price');
  const paperPriceHint = $('paper-price-hint');
  const paperTradeCancel = $('paper-trade-cancel');
  const paperTradeSubmit = $('paper-trade-submit');
  const paperDialogError = $('paper-dialog-error');
  const authPanel = $('auth-panel');
  const dashboardContent = $('dashboard-content');
  const sessionControls = $('session-controls');
  const fundamentalForm = $('fundamental-form');
  const fundamentalQuery = $('fundamental-query');
  const fundamentalYear = $('fundamental-year');
  const fundamentalReport = $('fundamental-report');
  const fundamentalStatus = $('fundamental-status');
  const fundamentalChoices = $('fundamental-choices');
  const fundamentalResults = $('fundamental-results');
  const fundamentalSubmitButton = $('fundamental-submit');
  const strategyControls = US_STRATEGIES.map(({ key }) => ({ key, input: $(`filter-${key}`), count: $(`count-${key}`) }));
  let requestSequence = 0;
  let activeController = null;
  let loadedSnapshot = null;
  let loadedKoreanSnapshot = null;
  let loadedCurrency = '';
  let loadedFreshness = false;
  let loadedKoreanFreshness = false;
  let loginPending = false;
  let activeMarket = 'us';
  let paperStore = null;
  let paperLedger = null;
  let paperStorageError = '';
  let paperTradeDraft = null;
  let paperHistoryLimit = 50;
  let fundamentalRequestSequence = 0;
  let fundamentalRequestController = null;
  let fundamentalPending = false;
  let freshnessTimer = null;
  const signalsVisible = () => loadedFreshness && loadedKoreanFreshness;
  if (fundamentalYear && fundamentalReport) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const defaultReport = month >= 11 ? '11014' : month >= 8 ? '11012' : month >= 5 ? '11013' : '11011';
    fundamentalYear.max = String(year);
    if (!fundamentalYear.value || Number(fundamentalYear.value) > year) {
      fundamentalYear.value = String(month < 5 ? year - 1 : year);
    }
    if ([...fundamentalReport.options].some((option) => option.value === defaultReport)) fundamentalReport.value = defaultReport;
  }

  const showMarket = (market) => {
    activeMarket = market === 'kr' ? 'kr' : 'us';
    const isUS = activeMarket === 'us';
    marketTabUS.setAttribute('aria-selected', String(isUS));
    marketTabUS.setAttribute('tabindex', isUS ? '0' : '-1');
    marketTabKR.setAttribute('aria-selected', String(!isUS));
    marketTabKR.setAttribute('tabindex', isUS ? '-1' : '0');
    marketPanelUS.hidden = !isUS;
    marketPanelKR.hidden = isUS;
    pageTitle.textContent = isUS ? '미국 시그널' : '한국 데이터';
  };

  const getPaperStorage = () => {
    if (paperStorageOverride) return paperStorageOverride;
    try { return globalThis.localStorage; } catch { return null; }
  };

  const ensurePaperLedger = () => {
    if (!client.isAuthenticated()) return false;
    if (paperLedger) return true;
    try {
      paperStore = getPaperStorage();
      paperLedger = readPaperState(paperStore);
      paperStorageError = '';
      return true;
    } catch (error) {
      paperStore = null;
      paperLedger = null;
      paperStorageError = error instanceof PaperTradingError && error.code === 'invalid-storage'
        ? '이 브라우저의 모의 거래 데이터 형식을 읽을 수 없습니다.'
        : '이 브라우저에서 모의 거래를 저장할 수 없습니다.';
      return false;
    }
  };

  const quoteForPosition = (position) => {
    if (position.market === 'KR') {
      if (!loadedKoreanSnapshot) return { state: 'unavailable', market: 'KR' };
      if (!loadedKoreanFreshness) return { state: 'stale', market: 'KR', date: loadedKoreanSnapshot.as_of };
      const row = loadedKoreanSnapshot.rows.find((item) => item.ticker === position.ticker);
      if (!row || row.date !== loadedKoreanSnapshot.as_of || !Number.isFinite(row.close) || row.close <= 0) {
        return { state: 'missing', market: 'KR', date: loadedKoreanSnapshot.as_of };
      }
      return {
          state: 'available', market: 'KR', price: row.close,
          previousClose: Number.isFinite(row.previousClose) && row.previousClose > 0 ? row.previousClose
            : Number.isFinite(row.previous_close) && row.previous_close > 0 ? row.previous_close : null,
          action: signalsVisible() ? row.action : '', date: row.date, timing: signalsVisible() ? row.timing : ''
      };
    }
    if (!loadedSnapshot) return { state: 'unavailable', market: 'US' };
    if (!loadedFreshness) return { state: 'stale', market: 'US', date: loadedSnapshot.as_of };
    const matches = [];
    for (const strategy of US_STRATEGIES) {
      const section = loadedSnapshot.strategies[strategy.key];
      if (section?.state !== 'available') continue;
      const row = section.rows.find((item) => firstText(item, ['ticker', 'symbol', 'code']).toUpperCase() === position.ticker);
      const price = row?.close ?? row?.price;
      if (!row || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue;
      const previousClose = Number.isFinite(row.previousClose) && row.previousClose > 0 ? row.previousClose
        : Number.isFinite(row.previous_close) && row.previous_close > 0 ? row.previous_close : null;
      matches.push({ strategy, row, price, previousClose });
    }
    if (!matches.length) return { state: 'missing', market: 'US', date: loadedSnapshot.as_of };
    if (new Set(matches.map(({ price }) => price)).size !== 1) {
      return { state: 'conflict', market: 'US', date: loadedSnapshot.as_of };
    }
    const preferred = matches.find(({ strategy }) => strategy.key === position.strategyKey) || matches[0];
    return {
      state: 'available', market: 'US', price: matches[0].price,
      previousClose: new Set(matches.map(({ previousClose }) => previousClose)).size === 1 ? matches[0].previousClose : null,
      action: signalsVisible() && preferred.strategy.key === position.strategyKey ? scalarText(preferred.row.action).toUpperCase() : '',
      date: loadedSnapshot.as_of,
      timing: signalsVisible() && preferred.strategy.key === position.strategyKey ? firstText(preferred.row, ['timing', 'next_step']) : ''
    };
  };

  const renderPaperPanel = () => {
    if (!client.isAuthenticated()) {
      paperPanel.hidden = true;
      return;
    }
    paperPanel.hidden = false;
    if (!ensurePaperLedger()) {
      paperStatusPill.textContent = '저장 불가';
      paperStatusPill.dataset.state = 'warning';
      paperPeriod.textContent = '모의 장부 저장을 사용할 수 없습니다.';
      paperStartButton.disabled = true;
      paperStateLabel.textContent = paperStorageError;
      paperStateLabel.dataset.state = 'error';
      paperPerformance.replaceChildren();
      renderPaperRecommendations(documentRef, paperUSRecommendations, 'US', [], false, () => {}, !signalsVisible());
      renderPaperRecommendations(documentRef, paperKRRecommendations, 'KR', [], false, () => {}, !signalsVisible());
      renderPaperPositions(documentRef, paperPositions, emptyPaperState(), false, quoteForPosition, () => {});
      renderPaperHistory(documentRef, paperHistory, []);
      return;
    }

    const now = new Date();
    const trial = paperTrialStatus(paperLedger, now);
    const canTrade = trial.active;
    paperStatusPill.textContent = !trial.started ? '시작 전' : trial.active ? '진행 중' : '기간 종료';
    paperStatusPill.dataset.state = trial.active ? 'success' : trial.expired ? 'warning' : 'neutral';
    paperStartButton.hidden = trial.started;
    paperStartButton.disabled = trial.started;
    paperPeriod.textContent = trial.started
      ? `${formatPaperDate(paperLedger.trial.startedAt)} 시작 · ${formatPaperDate(paperLedger.trial.endsAt)} 종료`
      : '시작 버튼을 누르면 오늘부터 한 달간 기록할 수 있습니다.';
    paperStateLabel.textContent = !trial.started
      ? '기간 시작 전입니다. 시작 버튼을 누른 뒤 모의 거래를 기록하세요.'
      : trial.active
        ? `모의투자 진행 중 · 기록 ${paperLedger.trades.length}건 · 약 ${Math.ceil(trial.remainingMs / 86_400_000)}일 남음`
        : `모의투자 기간이 끝났습니다. ${paperLedger.trades.length}건의 기존 기록은 이 브라우저에 남아 있습니다.`;
    paperStateLabel.dataset.state = trial.expired ? 'warning' : trial.active ? 'success' : 'info';

    paperPerformance.replaceChildren();
    renderPaperPortfolioSummary(documentRef, paperPerformance, paperLedger.trades, quoteForPosition, {
      US: { fresh: loadedFreshness, date: loadedSnapshot?.as_of || '' },
      KR: { fresh: loadedKoreanFreshness, date: loadedKoreanSnapshot?.as_of || '' }
    });

    const candidates = collectPaperRecommendations(loadedSnapshot, loadedFreshness, loadedKoreanSnapshot, loadedKoreanFreshness);
    renderPaperRecommendations(documentRef, paperUSRecommendations, 'US', candidates.us, canTrade,
      (item) => openPaperTrade({ ...item, side: 'BUY', quantity: 1 }), !signalsVisible());
    renderPaperRecommendations(documentRef, paperKRRecommendations, 'KR', candidates.kr, canTrade,
      (item) => openPaperTrade({ ...item, side: 'BUY', quantity: 1 }), !signalsVisible());
    renderPaperPositions(documentRef, paperPositions, paperLedger, canTrade, quoteForPosition,
      (item) => openPaperTrade({ ...item, side: 'SELL' }));
    renderPaperHistory(documentRef, paperHistory, paperLedger.trades, paperHistoryLimit, () => {
      paperHistoryLimit += 50;
      renderPaperPanel();
    });
  };

  const openPaperTrade = (draft) => {
    if (!ensurePaperLedger()) {
      setStatus(paperStateLabel, paperStorageError, 'error');
      return;
    }
    if (!paperTrialStatus(paperLedger).active) {
      setStatus(paperStateLabel, paperLedger.trial ? '모의투자 기간이 끝나 거래를 추가할 수 없습니다.' : '먼저 한 달 모의투자를 시작하세요.', 'warning');
      return;
    }
    const referencePrice = Number.isFinite(draft.referencePrice) ? draft.referencePrice : draft.price;
    paperTradeDraft = { ...draft, referencePrice };
    const marketLabel = draft.market === 'KR' ? '한국' : '미국';
    const sideLabel = draft.side === 'BUY' ? '모의 매수' : '모의 매도';
    paperDialogTitle.textContent = `${sideLabel} 확인`;
    paperDialogContext.textContent = `${marketLabel} ${draft.ticker} · ${draft.strategyLabel} · 신호 기준일 ${draft.signalDate}${draft.timing ? ` · 추천 타이밍: ${draft.timing}` : ''}`;
    paperQuantity.value = String(draft.quantity || 1);
    paperPrice.value = Number.isFinite(referencePrice) && referencePrice > 0 ? String(referencePrice) : '';
    paperPriceHint.textContent = Number.isFinite(referencePrice) && referencePrice > 0
      ? `최근 종가 ${paperPriceText(referencePrice, draft.currency || paperCurrency(draft.market))}가 기본값입니다. 실시간 호가가 아니므로 모의 체결가를 직접 확인·수정하세요.`
      : '최근 종가를 불러올 수 없습니다. 모의 체결가를 직접 입력하세요.';
    paperTradeSubmit.textContent = `${sideLabel} 기록`;
    paperDialogError.hidden = true;
    paperTradeDialog.hidden = false;
  };

  const closePaperTradeDialog = () => {
    paperTradeDialog.hidden = true;
    paperTradeDraft = null;
    paperDialogError.hidden = true;
  };

  const onPaperStart = () => {
    if (!ensurePaperLedger()) {
      renderPaperPanel();
      return;
    }
    try {
      paperLedger = writePaperState(paperStore, startPaperTrial(paperLedger, new Date()));
      renderPaperPanel();
    } catch {
      paperStorageError = '모의투자 시작 기록을 저장하지 못했습니다.';
      renderPaperPanel();
    }
  };

  const onPaperSubmit = () => {
    if (!client.isAuthenticated() || !paperTradeDraft || !ensurePaperLedger()) return;
    const quantity = Number(paperQuantity.value);
    const price = Number(paperPrice.value);
    const signalDate = /^\d{4}-\d{2}-\d{2}$/.test(paperTradeDraft.signalDate || '')
      ? paperTradeDraft.signalDate : marketLocalDate(paperTradeDraft.market);
    try {
      const side = paperTradeDraft.side;
      const next = addPaperTrade(paperLedger, {
        market: paperTradeDraft.market,
        ticker: paperTradeDraft.ticker,
        strategyKey: paperTradeDraft.strategyKey,
        side: paperTradeDraft.side,
        quantity,
        price,
        signalDate
      }, new Date());
      paperLedger = writePaperState(paperStore, next);
      closePaperTradeDialog();
      renderPaperPanel();
      setStatus(paperStateLabel, `${side === 'SELL' ? '모의 매도' : '모의 매수'}를 기록했습니다.`, 'success');
    } catch (error) {
      const message = error instanceof PaperTradingError && error.code === 'oversell'
        ? '보유 모의 수량보다 많이 매도할 수 없습니다.'
        : error instanceof PaperTradingError && error.code === 'max-holdings'
          ? '국내 EMA/MOM의 모의 보유 한도는 5종목입니다.'
        : error instanceof PaperTradingError && error.code === 'trial-expired'
          ? '모의투자 기간이 끝나 새 거래를 기록할 수 없습니다.'
          : '수량·가격 또는 브라우저 저장 상태를 확인해 주세요.';
      paperDialogError.textContent = message;
      paperDialogError.hidden = false;
    }
  };

  const syncAuth = () => {
    const authenticated = client.isAuthenticated();
    if (authPanel) authPanel.hidden = authenticated;
    if (dashboardContent) dashboardContent.hidden = !authenticated;
    if (sessionControls) sessionControls.hidden = !authenticated;
    authIndicator.textContent = authenticated ? '로그인됨 · 메모리에만 보관' : '로그아웃';
    authIndicator.dataset.state = authenticated ? 'success' : 'neutral';
    refreshButton.disabled = !authenticated;
    signoutButton.disabled = !authenticated;
    loginButton.disabled = authenticated || loginPending;
    usernameInput.disabled = authenticated;
    passwordInput.disabled = authenticated;
  };

  const clearRenderedData = () => {
    if (freshnessTimer !== null) globalThis.clearTimeout(freshnessTimer);
    freshnessTimer = null;
    loadedSnapshot = null;
    loadedKoreanSnapshot = null;
    loadedCurrency = '';
    loadedFreshness = false;
    loadedKoreanFreshness = false;
    if (heldTickers) heldTickers.value = '';
    if (krHeldTickers) krHeldTickers.value = '';
    freshness.textContent = '불러오지 않음';
    freshness.dataset.state = 'neutral';
    asOf.textContent = '제공된 스냅샷 날짜 없음';
    snapshotMeta.hidden = true;
    sourceBasis.textContent = '출처 및 기준 메타데이터가 제공되지 않았습니다.';
    freshnessNote.textContent = '';
    overlapCount.textContent = '불러오지 않음';
    overlapCount.dataset.state = 'neutral';
    overlapState.textContent = '비공개 스냅샷을 불러오지 않았습니다.';
    overlapState.dataset.state = 'info';
    overlapResults.replaceChildren();
    overlapResults.hidden = true;
    strategyFilters.disabled = true;
    clearFiltersButton.disabled = true;
    conditionalSellState.textContent = '보유 티커를 입력하면 일치하는 전략의 조건부 매도 신호만 표시합니다.';
    conditionalSellState.dataset.state = 'info';
    conditionalSellResults.replaceChildren();
    conditionalSellResults.hidden = true;
    krFreshness.textContent = '불러오지 않음';
    krFreshness.dataset.state = 'neutral';
    krAsOf.textContent = '제공된 스냅샷 날짜 없음';
    krSourceBasis.textContent = '출처 및 기준 메타데이터가 제공되지 않았습니다.';
    krFreshnessNote.textContent = '';
    krSignalCount.textContent = '불러오지 않음';
    krSignalCount.dataset.state = 'neutral';
    krSignalState.textContent = '한국 비공개 스냅샷을 불러오지 않았습니다.';
    krSignalState.dataset.state = 'info';
    krSignalResults.replaceChildren();
    krSignalResults.hidden = true;
    krConditionalSellState.textContent = '보유 종목코드를 입력하면 일치하는 조건부 매도만 표시합니다.';
    krConditionalSellState.dataset.state = 'info';
    krConditionalSellResults.replaceChildren();
    krConditionalSellResults.hidden = true;
    paperPanel.hidden = true;
    paperUSRecommendations.replaceChildren();
    paperKRRecommendations.replaceChildren();
    paperPositions.replaceChildren();
    paperHistory.replaceChildren();
    paperPerformance.replaceChildren();
    paperTradeDialog.hidden = true;
    paperTradeDraft = null;
    for (const control of strategyControls) {
      control.count.textContent = '—';
      control.count.dataset.state = 'neutral';
    }
  };
  const clearFundamentalView = () => {
    fundamentalRequestSequence += 1;
    if (fundamentalRequestController) fundamentalRequestController.abort();
    fundamentalRequestController = null;
    fundamentalPending = false;
    if (fundamentalQuery) fundamentalQuery.value = '';
    if (fundamentalChoices) { fundamentalChoices.replaceChildren(); fundamentalChoices.hidden = true; }
    if (fundamentalResults) { fundamentalResults.replaceChildren(); fundamentalResults.hidden = true; }
    if (fundamentalStatus) setStatus(fundamentalStatus,
      'OpenDART 조회는 로그인 후 인증 Worker를 통해 진행하며 입력과 결과는 저장하지 않습니다.', 'info');
    if (fundamentalSubmitButton) fundamentalSubmitButton.disabled = !client.isAuthenticated();
  };

  const resetFilters = () => {
    for (const control of strategyControls) control.input.checked = false;
  };

  const recheckLoadedFreshness = () => {
    if (!client.isAuthenticated() || (!loadedSnapshot && !loadedKoreanSnapshot)) return;
    const assessments = assessSignalFreshness(loadedSnapshot, loadedKoreanSnapshot);
    const usExpired = loadedFreshness && !assessments.us.current;
    const krExpired = loadedKoreanFreshness && !assessments.kr.current;
    if (!usExpired && !krExpired) return;
    if (usExpired) {
      loadedFreshness = false;
      freshness.textContent = '오래됨 — 시그널 표시 안 함';
      freshness.dataset.state = 'warning';
      freshnessNote.textContent = `최신 완료 세션 기준일(${assessments.us.expectedDate})이 바뀌어 신호를 숨겼습니다. 새로고침해 주세요.`;
    }
    if (krExpired) loadedKoreanFreshness = false;
    if (loadedSnapshot) {
      displayOverlap(documentRef, loadedSnapshot, loadedCurrency, false, strategyFilters, clearFiltersButton,
        overlapCount, overlapState, overlapResults, strategyControls);
      displayConditionalSales(documentRef, loadedSnapshot, loadedCurrency, false, heldTickers,
        conditionalSellState, conditionalSellResults);
      for (const control of strategyControls) {
        control.count.textContent = '—';
        control.count.dataset.state = 'neutral';
      }
    }
    if (loadedKoreanSnapshot) displayKoreanSnapshot(documentRef, loadedKoreanSnapshot, loadedKoreanFreshness, assessments.kr, {
      freshness: krFreshness, asOf: krAsOf, sourceBasis: krSourceBasis, freshnessNote: krFreshnessNote,
      signalCount: krSignalCount, signalState: krSignalState, signalResults: krSignalResults,
      heldTickers: krHeldTickers, conditionalSellState: krConditionalSellState,
      conditionalSellResults: krConditionalSellResults
    }, false);
    closePaperTradeDialog();
    renderPaperPanel();
    setStatus(status, '데이터 기준일이 바뀌어 양 시장 신호를 숨겼습니다. 새로고침해 주세요.', 'warning');
  };

  const scheduleFreshnessCheck = () => {
    if (freshnessTimer !== null) globalThis.clearTimeout(freshnessTimer);
    const checkedAt = Date.now();
    recheckLoadedFreshness();
    if (!loadedFreshness && !loadedKoreanFreshness) { freshnessTimer = null; return; }
    const nextMinute = checkedAt + 60_000 - checkedAt % 60_000 + 10;
    freshnessTimer = globalThis.setTimeout(() => {
      freshnessTimer = null;
      scheduleFreshnessCheck();
    }, Math.max(0, nextMinute - Date.now()));
    freshnessTimer?.unref?.();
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
      const [usResult, krResult] = await Promise.allSettled([
        client.fetchLatest({ signal: controller.signal }),
        client.fetchKoreanLatest({ signal: controller.signal })
      ]);
      if (sequence !== requestSequence) return;
      const authFailure = [usResult, krResult].find((result) => result.status === 'rejected'
        && result.reason instanceof DashboardError && result.reason.code === 'unauthorized');
      if (authFailure) {
        client.clear();
        syncAuth();
        clearRenderedData();
        setStatus(status, friendlyMessage(authFailure.reason), 'error');
        return;
      }

      const assessments = assessSignalFreshness(
        usResult.status === 'fulfilled' ? usResult.value : null,
        krResult.status === 'fulfilled' ? krResult.value : null
      );
      loadedFreshness = assessments.us.current;
      loadedKoreanFreshness = assessments.kr.current;
      const statusParts = [];
      let hasError = false;
      let allFresh = true;
      if (usResult.status === 'fulfilled') {
        const snapshot = usResult.value;
        const assessment = assessments.us;
        const futureDated = snapshot.as_of > marketLocalDate('US');
        const isFresh = assessment.current;
        const currency = scalarText(snapshot.source.currency, 12) || 'USD';
        loadedSnapshot = snapshot;
        loadedCurrency = currency;
        loadedFreshness = isFresh;
        freshness.textContent = isFresh ? '무료 SIP 기준 최신' : '오래됨 — 시그널 표시 안 함';
        freshness.dataset.state = isFresh ? 'success' : 'warning';
        asOf.textContent = `스냅샷 기준일: ${snapshot.as_of}`;
        sourceBasis.textContent = renderSourceBasis(documentRef, snapshot.source);
        freshnessNote.textContent = isFresh
          ? `미국 장 마감 후 30분이 지난 최신 완료 일봉(${assessment.expectedDate})까지 사용합니다. 당일 미완성 일봉은 포함하지 않습니다.`
          : futureDated
            ? `스냅샷 날짜 ${snapshot.as_of}이(가) 미국 시장 날짜(${marketLocalDate('US')})보다 미래이므로 시그널을 표시하지 않습니다.`
            : `스냅샷 날짜 ${snapshot.as_of}이(가) 30분 지연된 최신 완료 세션 기준일(${assessment.expectedDate})과 일치하지 않아 시그널을 표시하지 않습니다.`;
        snapshotMeta.hidden = false;
        displayOverlap(documentRef, snapshot, currency, signalsVisible(), strategyFilters, clearFiltersButton,
          overlapCount, overlapState, overlapResults, strategyControls);
        displayConditionalSales(documentRef, snapshot, currency, signalsVisible(), heldTickers,
          conditionalSellState, conditionalSellResults);
        const missing = US_STRATEGIES.filter(({ key }) => snapshot.strategies[key].state !== 'available');
        const missingLabels = missing.map(({ label }) => label);
        allFresh = allFresh && isFresh && !missing.length;
        statusParts.push(!isFresh ? '미국 데이터가 오래되어 신호를 숨겼습니다.'
          : missing.length ? `미국 전략 데이터 부족: ${missingLabels.join(' · ')}` : `미국 ${snapshot.as_of} 무료 SIP 기준 최신`);
      } else {
        hasError = true;
        allFresh = false;
        freshness.textContent = '불러오지 못함';
        freshness.dataset.state = 'warning';
        statusParts.push(`미국: ${friendlyMessage(usResult.reason)}`);
      }

      if (krResult.status === 'fulfilled') {
        const snapshot = krResult.value;
        const assessment = assessments.kr;
        const isFresh = assessment.current;
        loadedKoreanSnapshot = snapshot;
        loadedKoreanFreshness = isFresh;
        displayKoreanSnapshot(documentRef, snapshot, isFresh, assessment, {
          freshness: krFreshness, asOf: krAsOf, sourceBasis: krSourceBasis, freshnessNote: krFreshnessNote,
          signalCount: krSignalCount, signalState: krSignalState, signalResults: krSignalResults,
          heldTickers: krHeldTickers, conditionalSellState: krConditionalSellState,
          conditionalSellResults: krConditionalSellResults
        }, signalsVisible());
        allFresh = allFresh && isFresh;
        statusParts.push(isFresh ? `한국 EMA/MOM ${snapshot.as_of} 최신` : '한국 데이터가 오래되어 신호를 숨겼습니다.');
      } else {
        hasError = true;
        allFresh = false;
        krFreshness.textContent = '불러오지 못함';
        krFreshness.dataset.state = 'warning';
        krSignalCount.textContent = '표시 안 함';
        krSignalCount.dataset.state = 'warning';
        setStatus(krSignalState, friendlyMessage(krResult.reason), 'error');
        setStatus(krConditionalSellState, '한국 스냅샷을 불러온 뒤 확인할 수 있습니다.', 'warning');
        statusParts.push(`한국: ${friendlyMessage(krResult.reason)}`);
      }
      if (!signalsVisible()) statusParts.push('양 시장 신호를 모두 숨겼습니다.');
      renderPaperPanel();
      setStatus(status, statusParts.join(' · '), hasError ? 'warning' : allFresh ? 'success' : 'error');
      scheduleFreshnessCheck();
    } catch (error) {
      if (sequence !== requestSequence) return;
      clearRenderedData();
      if (error instanceof DashboardError && error.code === 'unauthorized') {
        client.clear();
        syncAuth();
      }
      if (client.isAuthenticated()) renderPaperPanel();
      setStatus(status, friendlyMessage(error), 'error');
    } finally {
      if (sequence === requestSequence) {
        activeController = null;
        refreshButton.disabled = !client.isAuthenticated();
      }
    }
  };

  const scrollToCurrentHash = () => {
    const rawHash = globalThis.location?.hash?.slice(1) || '';
    if (!rawHash) return;
    let targetId = rawHash;
    try { targetId = decodeURIComponent(rawHash); } catch { return; }
    const target = $(targetId);
    if (target && !target.hidden) target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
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
      scrollToCurrentHash();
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
    resetFilters();
    showMarket('us');
    clearRenderedData();
    paperLedger = null;
    paperStore = null;
    paperStorageError = '';
    syncAuth();
    clearFundamentalView();
    setStatus(status, '로그아웃했으며 표시된 스냅샷을 지웠습니다.', 'info');
  };

  const onAuthChange = (event) => {
    syncAuth();
    if (event?.detail?.authenticated === false) {
      requestSequence += 1;
      if (activeController) activeController.abort();
      activeController = null;
      resetFilters();
      showMarket('us');
      clearRenderedData();
      paperLedger = null;
      paperStore = null;
      paperStorageError = '';
      clearFundamentalView();
      setStatus(status, '서버 세션이 만료되었습니다. 비공개 데이터를 불러오려면 다시 로그인하세요.', 'error');
    }
  };

  const onFilterChange = () => {
    if (!loadedSnapshot) return;
    displayOverlap(documentRef, loadedSnapshot, loadedCurrency, signalsVisible(), strategyFilters,
      clearFiltersButton, overlapCount, overlapState, overlapResults, strategyControls);
  };
  const onClearFilters = () => {
    resetFilters();
    onFilterChange();
  };
  const onHeldTickersInput = () => {
    if (loadedSnapshot) displayConditionalSales(documentRef, loadedSnapshot, loadedCurrency,
      signalsVisible(), heldTickers, conditionalSellState, conditionalSellResults);
  };
  const onKoreanHeldTickersInput = () => {
    if (loadedKoreanSnapshot) displayKoreanConditionalSales(documentRef, loadedKoreanSnapshot,
      signalsVisible(), krHeldTickers, krConditionalSellState, krConditionalSellResults);
  };
  const onSelectUS = () => showMarket('us');
  const onSelectKR = () => showMarket('kr');
  const onPaperCancel = () => closePaperTradeDialog();
  const requestFundamental = async (params) => {
    if (!client.isAuthenticated()) {
      setStatus(fundamentalStatus, '기본정보를 조회하려면 먼저 로그인하세요.', 'warning');
      return;
    }
    fundamentalRequestSequence += 1;
    const sequence = fundamentalRequestSequence;
    if (fundamentalRequestController) fundamentalRequestController.abort();
    fundamentalRequestController = new AbortController();
    const controller = fundamentalRequestController;
    fundamentalPending = true;
    if (fundamentalSubmitButton) fundamentalSubmitButton.disabled = true;
    fundamentalChoices?.replaceChildren();
    if (fundamentalChoices) fundamentalChoices.hidden = true;
    fundamentalResults?.replaceChildren();
    if (fundamentalResults) fundamentalResults.hidden = true;
    setStatus(fundamentalStatus, '인증 Worker를 통해 OpenDART에 조회 중입니다…', 'loading');
    try {
      const payload = await client.fetchFundamentals(params, { signal: controller.signal });
      if (sequence !== fundamentalRequestSequence) return;
      if (payload.state === 'choices') {
        const candidates = Array.isArray(payload.candidates) ? payload.candidates.filter((candidate) =>
          isPlainObject(candidate) && typeof candidate.name === 'string' && candidate.name.length <= 120
          && typeof candidate.stockCode === 'string' && /^\d{6}$/.test(candidate.stockCode)
          && typeof candidate.corpCode === 'string' && /^\d{8}$/.test(candidate.corpCode)).slice(0, 10) : [];
        if (!candidates.length || !fundamentalChoices) throw safeError('invalid-content');
        const list = documentRef.createElement('div');
        list.className = 'fundamental-candidate-list';
        for (const candidate of candidates) {
          const button = addTextElement(documentRef, list, 'button', 'fundamental-candidate', `${candidate.name} · ${candidate.stockCode}`);
          button.type = 'button';
          button.addEventListener('click', () => requestFundamental({
            corpCode: candidate.corpCode,
            bsnsYear: String(fundamentalYear?.value || ''),
            reprtCode: fundamentalReport?.value || ''
          }));
        }
        fundamentalChoices.replaceChildren(list);
        fundamentalChoices.hidden = false;
        setStatus(fundamentalStatus, payload.moreMatches
          ? '회사명이 여러 상장사와 일치합니다. 아래 목록에서 회사를 선택하세요. 더 많은 결과가 있으면 회사명을 더 구체적으로 입력하세요.'
          : '회사명이 여러 상장사와 일치합니다. 아래에서 조회할 회사를 선택하세요.', 'info');
      } else if (payload.state === 'not-found') {
        setStatus(fundamentalStatus, 'OpenDART 회사코드 목록에서 한국 상장사를 찾지 못했습니다. 종목코드나 회사명을 확인하세요.', 'warning');
      } else if (payload.state === 'no-data') {
        const companyName = typeof payload.company?.name === 'string' ? ` · ${payload.company.name}` : '';
        const period = typeof payload.period === 'string' ? ` (${payload.period})` : '';
        setStatus(fundamentalStatus, `해당 보고기간의 재무자료가 없습니다${companyName}${period}. 보고연도나 보고서 종류를 바꿔 보세요.`, 'warning');
      } else {
        renderFundamentalOutput(documentRef, fundamentalResults, payload);
        fundamentalResults.hidden = false;
        const companyName = typeof payload.company?.name === 'string' ? payload.company.name : '회사';
        const period = typeof payload.period?.label === 'string' ? payload.period.label : '선택한 보고기간';
        setStatus(fundamentalStatus, `${companyName} · ${period} 재무정보를 OpenDART에서 불러왔습니다.`, 'success');
      }
    } catch (error) {
      if (sequence !== fundamentalRequestSequence) return;
      setStatus(fundamentalStatus, fundamentalErrorMessage(error), error?.code === 'quota-exceeded' ? 'warning' : 'error');
    } finally {
      if (sequence === fundamentalRequestSequence) {
        fundamentalPending = false;
        fundamentalRequestController = null;
        if (fundamentalSubmitButton) fundamentalSubmitButton.disabled = false;
      }
    }
  };
  const onFundamentalSubmit = (event) => {
    event.preventDefault();
    if (fundamentalPending) return;
    const query = fundamentalQuery?.value?.trim() || '';
    const bsnsYear = String(fundamentalYear?.value || '');
    const reprtCode = fundamentalReport?.value || '';
    if (!query || !/^\d{4}$/.test(bsnsYear) || !['11011', '11013', '11012', '11014'].includes(reprtCode)) {
      setStatus(fundamentalStatus, '종목코드 또는 회사명, 사업연도와 보고서 종류를 확인하세요.', 'warning');
      return;
    }
    void requestFundamental({ query, bsnsYear, reprtCode });
  };

  form.addEventListener('submit', onSubmit);
  fundamentalForm?.addEventListener('submit', onFundamentalSubmit);
  marketTabUS.addEventListener('click', onSelectUS);
  marketTabKR.addEventListener('click', onSelectKR);
  refreshButton.addEventListener('click', refresh);
  signoutButton.addEventListener('click', onSignOut);
  clearFiltersButton.addEventListener('click', onClearFilters);
  for (const control of strategyControls) control.input.addEventListener('change', onFilterChange);
  heldTickers?.addEventListener('input', onHeldTickersInput);
  krHeldTickers?.addEventListener('input', onKoreanHeldTickersInput);
  paperStartButton?.addEventListener('click', onPaperStart);
  paperTradeSubmit?.addEventListener('click', onPaperSubmit);
  paperTradeCancel?.addEventListener('click', onPaperCancel);
  documentRef.addEventListener?.('visibilitychange', recheckLoadedFreshness);
  globalThis.addEventListener?.('private-signals-auth-change', onAuthChange);
  globalThis.addEventListener?.('pagehide', () => {
    requestSequence += 1;
    if (activeController) activeController.abort();
    activeController = null;
    client.clear();
    resetFilters();
    showMarket('us');
    clearRenderedData();
    paperLedger = null;
    paperStore = null;
    paperStorageError = '';
    clearFundamentalView();
  }, { once: true });
  showMarket(activeMarket);
  syncAuth();
  return { refresh, signOut: onSignOut, destroy() {
    onSignOut();
    form.removeEventListener('submit', onSubmit);
    fundamentalForm?.removeEventListener('submit', onFundamentalSubmit);
    marketTabUS.removeEventListener('click', onSelectUS);
    marketTabKR.removeEventListener('click', onSelectKR);
    refreshButton.removeEventListener('click', refresh);
    signoutButton.removeEventListener('click', onSignOut);
    clearFiltersButton.removeEventListener('click', onClearFilters);
    for (const control of strategyControls) control.input.removeEventListener('change', onFilterChange);
    heldTickers?.removeEventListener('input', onHeldTickersInput);
    krHeldTickers?.removeEventListener('input', onKoreanHeldTickersInput);
    paperStartButton?.removeEventListener('click', onPaperStart);
    paperTradeSubmit?.removeEventListener('click', onPaperSubmit);
    paperTradeCancel?.removeEventListener('click', onPaperCancel);
    documentRef.removeEventListener?.('visibilitychange', recheckLoadedFreshness);
  } };
}

if (typeof document !== 'undefined' && document.getElementById('login-form')) mountDashboard();
