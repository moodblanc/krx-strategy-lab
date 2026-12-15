export const PAPER_STORAGE_KEY = 'cue-private-paper-trading-v1';
export const PAPER_SCHEMA_VERSION = 1;
const MAX_TRADES = 1000;
const KR_MAX_OPEN_POSITIONS = 5;
const US_STRATEGIES = new Set(['us-lowvol', 'us-e', 'us-topn', 'us-rsi14', 'us-mom121']);
const KR_STRATEGIES = new Set(['EMA_MOM']);

export class PaperTradingError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PaperTradingError';
    this.code = code;
  }
}

const fail = (code) => { throw new PaperTradingError(code); };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIsoDate = (value) => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const validTicker = (market, ticker) => market === 'KR'
  ? typeof ticker === 'string' && /^[A-Za-z0-9]{6}$/.test(ticker)
  : market === 'US' && typeof ticker === 'string' && /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/.test(ticker);
const validStrategy = (market, strategyKey) => market === 'KR'
  ? KR_STRATEGIES.has(strategyKey)
  : market === 'US' && US_STRATEGIES.has(strategyKey);

function nextCalendarMonth(date) {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + 1);
  const daysInTargetMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, daysInTargetMonth));
  return result;
}

export function emptyPaperState() {
  return { schemaVersion: PAPER_SCHEMA_VERSION, trial: null, trades: [] };
}

function validateTrade(trade) {
  if (!isObject(trade) || typeof trade.id !== 'string' || trade.id.length > 100
      || !['US', 'KR'].includes(trade.market) || !validTicker(trade.market, trade.ticker)
      || !validStrategy(trade.market, trade.strategyKey) || !['BUY', 'SELL'].includes(trade.side)
      || !Number.isSafeInteger(trade.quantity) || trade.quantity < 1 || trade.quantity > 10_000_000
      || !Number.isFinite(trade.price) || trade.price <= 0 || trade.price > 1_000_000_000_000
      || !isIsoDate(trade.signalDate) || typeof trade.recordedAt !== 'string'
      || !Number.isFinite(Date.parse(trade.recordedAt))) return false;
  return true;
}

function validateState(state) {
  if (!isObject(state) || state.schemaVersion !== PAPER_SCHEMA_VERSION || !Array.isArray(state.trades)
      || state.trades.length > MAX_TRADES) fail('invalid-storage');
  if (state.trial !== null && (!isObject(state.trial)
      || typeof state.trial.startedAt !== 'string' || !Number.isFinite(Date.parse(state.trial.startedAt))
      || typeof state.trial.endsAt !== 'string' || !Number.isFinite(Date.parse(state.trial.endsAt))
      || Date.parse(state.trial.endsAt) <= Date.parse(state.trial.startedAt))) fail('invalid-storage');
  if (!state.trades.every(validateTrade)) fail('invalid-storage');
  try { calculatePaperLedger(state.trades); } catch { fail('invalid-storage'); }
  return state;
}

export function readPaperState(storage) {
  if (!storage || typeof storage.getItem !== 'function') fail('storage-unavailable');
  let raw;
  try { raw = storage.getItem(PAPER_STORAGE_KEY); } catch { fail('storage-unavailable'); }
  if (!raw) return emptyPaperState();
  try { return validateState(JSON.parse(raw)); } catch (error) {
    if (error instanceof PaperTradingError) throw error;
    fail('invalid-storage');
  }
}

export function writePaperState(storage, state) {
  if (!storage || typeof storage.setItem !== 'function') fail('storage-unavailable');
  const valid = validateState(state);
  try { storage.setItem(PAPER_STORAGE_KEY, JSON.stringify(valid)); } catch { fail('storage-unavailable'); }
  return valid;
}

export function startPaperTrial(state, now = new Date()) {
  validateState(state);
  if (state.trial) return state;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) fail('invalid-time');
  const start = new Date(now.getTime());
  return {
    ...state,
    trial: { startedAt: start.toISOString(), endsAt: nextCalendarMonth(start).toISOString() }
  };
}

export function paperTrialStatus(state, now = new Date()) {
  validateState(state);
  if (!state.trial) return { started: false, active: false, expired: false, remainingMs: 0 };
  const remainingMs = Date.parse(state.trial.endsAt) - now.getTime();
  return {
    started: true,
    active: remainingMs > 0,
    expired: remainingMs <= 0,
    remainingMs: Math.max(0, remainingMs)
  };
}

function calculatePaperLedger(trades = []) {
  const positions = new Map();
  for (const trade of trades) {
    if (!validateTrade(trade)) fail('invalid-storage');
    const key = `${trade.market}\u0000${trade.ticker}\u0000${trade.strategyKey}`;
    let position = positions.get(key);
    if (!position) {
      position = {
        market: trade.market,
        ticker: trade.ticker,
        strategyKey: trade.strategyKey,
        quantity: 0,
        averageCost: 0,
        realizedPnl: 0,
        firstBuyAt: null,
        firstBuyPrice: null
      };
      positions.set(key, position);
    }
    if (trade.side === 'BUY') {
      if (position.quantity === 0) {
        position.firstBuyAt = trade.recordedAt;
        position.firstBuyPrice = trade.price;
      }
      const newQuantity = position.quantity + trade.quantity;
      position.averageCost = ((position.averageCost * position.quantity) + trade.price * trade.quantity) / newQuantity;
      position.quantity = newQuantity;
    } else {
      if (trade.quantity > position.quantity) fail('invalid-storage');
      position.realizedPnl += (trade.price - position.averageCost) * trade.quantity;
      position.quantity -= trade.quantity;
      if (!position.quantity) {
        position.averageCost = 0;
        position.firstBuyAt = null;
        position.firstBuyPrice = null;
      }
    }
  }
  return [...positions.values()];
}

export function calculatePaperPositions(trades = []) {
  return calculatePaperLedger(trades).filter((position) => position.quantity > 0);
}

export function calculatePaperFirstBuyReturnPct(firstBuyPrice, currentPrice) {
  if (!Number.isFinite(firstBuyPrice) || firstBuyPrice <= 0
      || !Number.isFinite(currentPrice) || currentPrice <= 0) return null;
  return ((currentPrice - firstBuyPrice) / firstBuyPrice) * 100;
}

export function calculatePaperRealizedPnl(trades = [], market = null) {
  return calculatePaperLedger(trades)
    .filter((position) => market === null || position.market === market)
    .reduce((total, position) => total + position.realizedPnl, 0);
}

export function addPaperTrade(state, trade, now = new Date()) {
  validateState(state);
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) fail('invalid-time');
  if (!state.trial) fail('trial-not-started');
  if (now.getTime() >= Date.parse(state.trial.endsAt)) fail('trial-expired');
  if (!isObject(trade) || !['US', 'KR'].includes(trade.market) || !validTicker(trade.market, trade.ticker)
      || !validStrategy(trade.market, trade.strategyKey) || !['BUY', 'SELL'].includes(trade.side)
      || !Number.isSafeInteger(trade.quantity) || trade.quantity < 1 || trade.quantity > 10_000_000
      || !Number.isFinite(trade.price) || trade.price <= 0 || trade.price > 1_000_000_000_000
      || !isIsoDate(trade.signalDate)) fail('invalid-trade');
  if (state.trades.length >= MAX_TRADES) fail('trade-limit');
  const matching = calculatePaperPositions(state.trades).find((position) => position.market === trade.market
    && position.ticker === trade.ticker && position.strategyKey === trade.strategyKey);
  if (trade.side === 'BUY' && trade.market === 'KR' && !matching
      && calculatePaperPositions(state.trades).filter((position) => position.market === 'KR' && position.strategyKey === 'EMA_MOM').length >= KR_MAX_OPEN_POSITIONS) {
    fail('max-holdings');
  }
  if (trade.side === 'SELL' && (!matching || trade.quantity > matching.quantity)) fail('oversell');
  const recordedAt = now.toISOString();
  const id = `${now.getTime()}-${Math.random().toString(36).slice(2, 11)}`;
  const next = { ...state, trades: [...state.trades, { ...trade, id, recordedAt }] };
  validateState(next);
  return next;
}
