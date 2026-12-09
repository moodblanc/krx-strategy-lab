const EMA_PERIODS = [20, 50, 120, 200];
const RSI_PERIOD = 14;
const ATR_PERIOD = 14;
const MAX_HOLDINGS = 5;
const INITIAL_CAPITAL_DEFAULT = 100_000_000;
const DEFAULT_RANGE = Object.freeze({ start: '2021-12-08', end: '2026-12-04' });
const MOMENTUM_KINDS = new Set(['MOM_12_1', 'MOM_TOPN', 'MOM_DUAL', 'MOM_LOWVOL']);
const STRATEGY_NAMES = Object.freeze({
  EMA_MOM: 'Strategy 1 — EMA50/200 + MOM50',
  E: 'Strategy E — ER20 pullback + EMA20 exit',
  MOM_12_1: '12-1 모멘텀',
  MOM_TOPN: '상대 모멘텀 Top-N',
  MOM_DUAL: '절대 + 상대 모멘텀',
  MOM_LOWVOL: '저변동성 모멘텀'
});

export class BacktestError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'BacktestError';
    this.code = code;
  }
}

function num(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const result = Number(value);
  return Number.isFinite(result) ? result : NaN;
}

function isPositive(value) {
  return Number.isFinite(value) && value > 0;
}

function makeRing(size) {
  return { values: new Array(size).fill(NaN), next: 0, length: 0 };
}

function ringLag(ring, lag) {
  if (ring.length < lag) return NaN;
  const index = (ring.next - lag + ring.values.length) % ring.values.length;
  return ring.values[index];
}

function pushRing(ring, value) {
  ring.values[ring.next] = value;
  ring.next = (ring.next + 1) % ring.values.length;
  ring.length = Math.min(ring.length + 1, ring.values.length);
}

function makeTickerState(ticker, market, closeWindow = 273, volatilityWindow = 60) {
  return {
    ticker,
    market,
    lastValidClose: NaN,
    lastIndicatorClose: NaN,
    ema: Object.fromEntries(EMA_PERIODS.map((period) => [period, { value: NaN, count: 0 }])),
    ema50History: makeRing(10),
    closeHistory: makeRing(Math.max(201, closeWindow + 1)),
    returnHistory: makeRing(Math.max(2, volatilityWindow)),
    returnSum: 0,
    returnSquaredSum: 0,
    returnCount: 0,
    highHistory: makeRing(20),
    touchHistory: makeRing(10),
    erHistory: makeRing(11),
    turnoverHistory: makeRing(20),
    turnoverSum: 0,
    turnoverCount: 0,
    absDiffHistory: makeRing(20),
    absDiffSum: 0,
    rsiGain: NaN,
    rsiLoss: NaN,
    rsiCount: 0,
    atrValue: NaN,
    atrCount: 0,
    lastFeatures: null
  };
}

function updateRollingVolatility(state, dailyReturn) {
  const ring = state.returnHistory;
  const old = ring.values[ring.next];
  if (Number.isFinite(old)) {
    state.returnSum -= old;
    state.returnSquaredSum -= old * old;
    state.returnCount -= 1;
  }
  const value = Number.isFinite(dailyReturn) ? dailyReturn : NaN;
  ring.values[ring.next] = value;
  ring.next = (ring.next + 1) % ring.values.length;
  ring.length = Math.min(ring.length + 1, ring.values.length);
  if (Number.isFinite(value)) {
    state.returnSum += value;
    state.returnSquaredSum += value * value;
    state.returnCount += 1;
  }
  if (ring.length !== ring.values.length || state.returnCount !== ring.values.length) return NaN;
  const variance = (state.returnSquaredSum - state.returnSum ** 2 / state.returnCount) / (state.returnCount - 1);
  return Math.sqrt(Math.max(0, variance));
}

function updateEwm(state, key, period, value) {
  if (!Number.isFinite(value)) return NaN;
  const item = state.ema[period];
  const alpha = 2 / (period + 1);
  item.value = item.count === 0 ? value : alpha * value + (1 - alpha) * item.value;
  item.count += 1;
  return item.count >= period ? item.value : NaN;
}

function updateRollingTurnover(state, turnover) {
  const ring = state.turnoverHistory;
  const old = ring.values[ring.next];
  if (Number.isFinite(old)) {
    state.turnoverSum -= old;
    state.turnoverCount -= 1;
  }
  const value = Number.isFinite(turnover) ? turnover : NaN;
  ring.values[ring.next] = value;
  ring.next = (ring.next + 1) % ring.values.length;
  ring.length = Math.min(ring.length + 1, ring.values.length);
  if (Number.isFinite(value)) {
    state.turnoverSum += value;
    state.turnoverCount += 1;
  }
  return ring.length === 20 && state.turnoverCount === 20 ? state.turnoverSum / 20 : NaN;
}

function updateAbsDiff(state, difference) {
  const ring = state.absDiffHistory;
  const old = ring.values[ring.next];
  if (Number.isFinite(old)) state.absDiffSum -= old;
  const value = Number.isFinite(difference) ? difference : NaN;
  ring.values[ring.next] = value;
  ring.next = (ring.next + 1) % ring.values.length;
  ring.length = Math.min(ring.length + 1, ring.values.length);
  if (Number.isFinite(value)) state.absDiffSum += value;
  return ring.length === 20 && ring.values.every(Number.isFinite) ? state.absDiffSum : NaN;
}

function updateRsi(state, previousClose, close) {
  if (!Number.isFinite(previousClose) || !Number.isFinite(close)) return NaN;
  const delta = close - previousClose;
  const gain = Math.max(delta, 0);
  const loss = Math.max(-delta, 0);
  const alpha = 1 / RSI_PERIOD;
  if (state.rsiCount === 0) {
    state.rsiGain = gain;
    state.rsiLoss = loss;
  } else {
    state.rsiGain = alpha * gain + (1 - alpha) * state.rsiGain;
    state.rsiLoss = alpha * loss + (1 - alpha) * state.rsiLoss;
  }
  state.rsiCount += 1;
  if (state.rsiCount < RSI_PERIOD) return NaN;
  const denominator = state.rsiGain + state.rsiLoss;
  if (denominator === 0) return 50;
  if (state.rsiLoss === 0 && state.rsiGain > 0) return 100;
  if (state.rsiGain === 0 && state.rsiLoss > 0) return 0;
  return 100 * state.rsiGain / denominator;
}

function updateAtr(state, previousClose, high, low) {
  if (!Number.isFinite(previousClose) || !Number.isFinite(high) || !Number.isFinite(low)) return NaN;
  const trueRange = Math.max(
    high - low,
    Math.abs(high - previousClose),
    Math.abs(low - previousClose)
  );
  if (!Number.isFinite(trueRange)) return NaN;
  const alpha = 1 / ATR_PERIOD;
  state.atrValue = state.atrCount === 0
    ? trueRange
    : alpha * trueRange + (1 - alpha) * state.atrValue;
  state.atrCount += 1;
  return state.atrCount >= ATR_PERIOD ? state.atrValue : NaN;
}

function updateTickerForDate(state, row, benchmarkReturn, strategyConfig) {
  // Keep the first observed market label, matching the reference Python panel mapping.
  const open = num(row?.open);
  const high = num(row?.high);
  const low = num(row?.low);
  const rawClose = num(row?.close);
  const turnover = num(row?.turnover_krw);
  const marketCap = num(row?.market_cap_krw);
  const validOhlc = isPositive(open) && isPositive(high) && isPositive(low) && isPositive(rawClose);

  // A positive close may seed a ticker before its first usable OHLC bar; afterwards,
  // unusable bars never replace the last valid/seeded close used for marking.
  if (validOhlc || (!isPositive(state.lastValidClose) && isPositive(rawClose))) state.lastValidClose = rawClose;
  const close = Number.isFinite(state.lastValidClose) ? state.lastValidClose : NaN;
  const actual = validOhlc && Number.isFinite(turnover) && turnover > 0;
  if (!Number.isFinite(close)) {
    updateRollingTurnover(state, turnover);
    state.lastFeatures = {
      ticker: state.ticker, market: state.market, open, high, low, close: NaN,
      markClose: NaN, turnover, marketCap, validOhlc, actual,
      ema20: NaN, ema50: NaN, ema120: NaN, ema200: NaN,
      mom50: NaN, ret60: NaN, rsi14: NaN, atr14: NaN, avgTurn20: NaN,
      rs60: NaN, momentumReturn: NaN, absoluteMomentumReturn: NaN, volatility: NaN,
      emaCrossUp: false, emaCrossDown: false,
      signal1: false, signalE: false
    };
    return state.lastFeatures;
  }

  const previousClose = state.lastIndicatorClose;
  const previousEma50 = state.ema[50].count >= 50 ? state.ema[50].value : NaN;
  const previousEma200 = state.ema[200].count >= 200 ? state.ema[200].value : NaN;
  const ema50Lag10 = ringLag(state.ema50History, 10);

  // Rows without a tradable bar use the carried close for high/low, matching the
  // reference panel's forward-fill behavior while keeping actual=false for orders.
  const indicatorHigh = actual ? high : close;
  const indicatorLow = actual ? low : close;
  const ema20 = updateEwm(state, 20, 20, close);
  const ema50 = updateEwm(state, 50, 50, close);
  const ema120 = updateEwm(state, 120, 120, close);
  const ema200 = updateEwm(state, 200, 200, close);
  const close50 = ringLag(state.closeHistory, 50);
  const close60 = ringLag(state.closeHistory, 60);
  const mom50 = Number.isFinite(close50) && close50 > 0 ? close / close50 - 1 : NaN;
  const ret60 = Number.isFinite(close60) && close60 > 0 ? close / close60 - 1 : NaN;
  const momentumStart = ringLag(state.closeHistory, strategyConfig.momentumLookback);
  const momentumRecent = strategyConfig.momentumSkip > 0
    ? ringLag(state.closeHistory, strategyConfig.momentumSkip)
    : close;
  const momentumReturn = isPositive(momentumStart) && isPositive(momentumRecent)
    ? momentumRecent / momentumStart - 1
    : NaN;
  const absoluteMomentumReturn = isPositive(momentumStart) ? close / momentumStart - 1 : NaN;
  const dailyReturn = isPositive(previousClose) ? close / previousClose - 1 : NaN;
  const volatility = updateRollingVolatility(state, dailyReturn);
  const rsi14 = updateRsi(state, previousClose, close);
  const atr14 = updateAtr(state, previousClose, indicatorHigh, indicatorLow);
  const averageTurnover20 = updateRollingTurnover(state, turnover);
  const rs60 = Number.isFinite(ret60) && Number.isFinite(benchmarkReturn)
    ? ret60 - benchmarkReturn
    : NaN;

  const previousEmaTolerance = Number.EPSILON * 16 * Math.max(1, Math.abs(previousEma50), Math.abs(previousEma200));
  const currentEmaTolerance = Number.EPSILON * 16 * Math.max(1, Math.abs(ema50), Math.abs(ema200));
  const emaCrossUp = Number.isFinite(previousEma50) && Number.isFinite(previousEma200)
    && Number.isFinite(ema50) && Number.isFinite(ema200)
    && previousEma50 - previousEma200 <= previousEmaTolerance
    && ema50 - ema200 > currentEmaTolerance;
  const emaCrossDown = Number.isFinite(previousEma50) && Number.isFinite(previousEma200)
    && Number.isFinite(ema50) && Number.isFinite(ema200)
    && previousEma50 - previousEma200 >= -previousEmaTolerance
    && ema50 - ema200 < -currentEmaTolerance;

  const turnover20Array = state.turnoverHistory;
  const turnoverAverageReady = turnover20Array.length === 20 && state.turnoverCount === 20;
  const prior3 = [ringLag(state.highHistory, 1), ringLag(state.highHistory, 2), ringLag(state.highHistory, 3)];
  const previous3High = prior3.every(Number.isFinite) ? Math.max(...prior3) : NaN;
  const breakout = actual && Number.isFinite(previous3High) && close > previous3High
    && Number.isFinite(ema20) && close >= ema20;
  const highWindowReady = state.highHistory.length === 20;
  let prior20Max = -Infinity;
  let ageOfLatestMax = 0;
  if (highWindowReady) {
    // age=1 is the previous session; equal highs choose the most recent occurrence.
    for (let age = 20; age >= 1; age -= 1) {
      const value = ringLag(state.highHistory, age);
      if (Number.isFinite(value) && value >= prior20Max) {
        prior20Max = value;
        ageOfLatestMax = age;
      }
    }
  }
  const touchToday = Number.isFinite(ema20) && indicatorLow >= ema20 * 0.98
    && indicatorLow <= ema20 * 1.02;
  let hasRecentTouch = false;
  let erAtPriorHigh = NaN;
  if (breakout && highWindowReady && ageOfLatestMax >= 3 && ageOfLatestMax <= 10) {
    for (let age = 1; age <= ageOfLatestMax - 1; age += 1) {
      if (ringLag(state.touchHistory, age) === 1) hasRecentTouch = true;
    }
    erAtPriorHigh = ringLag(state.erHistory, ageOfLatestMax);
  }
  const eCore = breakout && highWindowReady && ageOfLatestMax >= 3 && ageOfLatestMax <= 10
    && hasRecentTouch && Number.isFinite(erAtPriorHigh) && erAtPriorHigh >= 0.4;
  const trend = actual && Number.isFinite(ema20) && Number.isFinite(ema50) && Number.isFinite(ema120)
    && Number.isFinite(ema50Lag10) && Number.isFinite(ret60)
    && close > ema50 && ema20 > ema50 && ema50 > ema120
    && ema50 > ema50Lag10 && ret60 > 0;
  const signalE = eCore && trend && Number.isFinite(rs60);

  const difference = Number.isFinite(previousClose) ? Math.abs(close - previousClose) : NaN;
  const path20 = updateAbsDiff(state, difference);
  const close20 = ringLag(state.closeHistory, 20);
  const er20 = Number.isFinite(close20) && Number.isFinite(path20) && path20 > 0
    ? Math.abs(close - close20) / path20
    : NaN;

  const features = {
    ticker: state.ticker, market: state.market,
    open: actual ? open : NaN,
    high: indicatorHigh, low: indicatorLow, close,
    markClose: state.lastValidClose,
    turnover, marketCap, validOhlc, actual,
    ema20, ema50, ema120, ema200, mom50, ret60, rsi14, atr14,
    avgTurn20: averageTurnover20, turnoverAverageReady, rs60,
    momentumReturn, absoluteMomentumReturn, volatility,
    emaCrossUp, emaCrossDown,
    signal1: actual && emaCrossUp && Number.isFinite(mom50) && mom50 > 0,
    signalE,
    er20
  };

  pushRing(state.closeHistory, close);
  pushRing(state.highHistory, indicatorHigh);
  pushRing(state.touchHistory, touchToday ? 1 : 0);
  pushRing(state.erHistory, er20);
  pushRing(state.ema50History, ema50);
  state.lastIndicatorClose = close;
  state.lastFeatures = features;
  return features;
}

function validateConfig(config, manifest, dates) {
  const start = String(config.start || DEFAULT_RANGE.start);
  const end = String(config.end || DEFAULT_RANGE.end);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    throw new BacktestError('invalid-period', '백테스트 시작일과 종료일을 확인해 주세요.');
  }
  if (start < DEFAULT_RANGE.start || end > DEFAULT_RANGE.end) {
    throw new BacktestError('outside-verified-range', '검증된 기간은 2021-12-08~2026-12-04입니다.');
  }
  const requestedDates = dates.filter((day) => day >= start && day <= end);
  if (requestedDates.length < 2) {
    throw new BacktestError('invalid-period', '거래일이 두 번 이상 포함되도록 기간을 선택해 주세요.');
  }
  const initialCapital = num(config.initialCapital ?? INITIAL_CAPITAL_DEFAULT);
  const marketCapFloor = num(config.marketCapFloor ?? 2_000 * 100_000_000);
  const minTurnover = num(config.minTurnover ?? 10 * 100_000_000);
  const maxHoldings = num(config.maxHoldings ?? 5);
  const commissionRate = num(config.commissionBps ?? 1.5) / 10_000;
  const slippageRate = num(config.slippageBps ?? 10) / 10_000;
  const sellTaxRate = num(config.sellTaxBps ?? 18) / 10_000;
  const kind = String(config.kind || 'EMA_MOM');
  const turnoverMode = config.turnoverMode === 'avg20' ? 'avg20' : 'daily';
  const universe = ['KRX 전체', 'KOSPI', 'KOSDAQ'].includes(config.universe) ? config.universe : 'KRX 전체';
  const momentumDefaults = kind === 'MOM_12_1' ? { lookback: 252, skip: 21 }
    : kind === 'MOM_TOPN' || kind === 'MOM_DUAL' ? { lookback: 126, skip: 21 }
      : { lookback: 126, skip: 0 };
  const momentumLookback = num(config.momentumLookback ?? momentumDefaults.lookback);
  const momentumSkip = num(config.momentumSkip ?? momentumDefaults.skip);
  const momentumFloor = num(config.momentumFloor ?? 0);
  const absoluteMomentumFloor = num(config.absoluteMomentumFloor ?? 0);
  const requestedTopN = num(config.topN ?? 10);
  const lowVolCandidateCount = num(config.lowVolCandidateCount ?? 30);
  const lowVolHoldings = num(config.lowVolHoldings ?? 10);
  const volatilityLookback = num(config.volatilityLookback ?? 60);
  const rebalance = String(config.rebalance || 'monthly');
  const weightMode = String(config.weightMode || 'equal');
  const recognizedKind = kind === 'EMA_MOM' || kind === 'E' || MOMENTUM_KINDS.has(kind);
  if (!(initialCapital > 0) || !(marketCapFloor >= 0) || !(minTurnover >= 0)
      || !Number.isInteger(maxHoldings) || maxHoldings < 1 || maxHoldings > MAX_HOLDINGS
      || !(commissionRate >= 0) || !(slippageRate >= 0) || !(sellTaxRate >= 0)
      || !recognizedKind) {
    throw new BacktestError('invalid-config', '투자금액·필터·보유 수·비용 설정을 확인해 주세요.');
  }
  if (MOMENTUM_KINDS.has(kind) && (
    !Number.isInteger(momentumLookback) || momentumLookback < 2 || momentumLookback > 756
    || !Number.isInteger(momentumSkip) || momentumSkip < 0 || momentumSkip >= momentumLookback
    || !Number.isFinite(momentumFloor) || momentumFloor < -1 || momentumFloor > 20
    || !Number.isFinite(absoluteMomentumFloor) || absoluteMomentumFloor < -1 || absoluteMomentumFloor > 20
    || !Number.isInteger(volatilityLookback) || volatilityLookback < 2 || volatilityLookback > 504
    || !['monthly', 'weekly', 'quarterly'].includes(rebalance)
  )) throw new BacktestError('invalid-config', '모멘텀 기간·기준·리밸런싱 설정을 확인해 주세요.');
  if ((kind === 'MOM_TOPN' || kind === 'MOM_DUAL')
      && (!Number.isInteger(requestedTopN) || requestedTopN < 1 || requestedTopN > 100)) {
    throw new BacktestError('invalid-config', '상위 보유 수를 1~100종목으로 설정해 주세요.');
  }
  if (kind === 'MOM_TOPN' && !['equal', 'inverse-vol'].includes(weightMode)) {
    throw new BacktestError('invalid-config', '비중 방식을 확인해 주세요.');
  }
  if (kind === 'MOM_LOWVOL'
      && (!Number.isInteger(lowVolCandidateCount) || lowVolCandidateCount < 1 || lowVolCandidateCount > 200
        || !Number.isInteger(lowVolHoldings) || lowVolHoldings < 1 || lowVolHoldings > 100)) {
    throw new BacktestError('invalid-config', '저변동성 후보군·보유 수 설정을 확인해 주세요.');
  }
  const actualStart = requestedDates[0];
  const actualEnd = requestedDates[requestedDates.length - 1];
  if (actualStart < manifest.default_test_period.start || actualEnd > manifest.default_test_period.end) {
    throw new BacktestError('outside-verified-range', 'manifest 검증 범위 밖의 날짜가 포함되어 있습니다.');
  }
  return {
    start: actualStart, end: actualEnd, requestedStart: start, requestedEnd: end,
    initialCapital, marketCapFloor, minTurnover, maxHoldings,
    commissionRate, slippageRate, sellTaxRate, kind, turnoverMode, universe,
    momentumLookback, momentumSkip, momentumFloor, absoluteMomentumFloor,
    topN: requestedTopN, lowVolCandidateCount, lowVolHoldings, volatilityLookback,
    rebalance, weightMode,
    momentumWindow: MOMENTUM_KINDS.has(kind) ? momentumLookback : 273,
    strategyCapFloor: kind === 'E' ? Math.max(marketCapFloor, 500_000_000_000) : marketCapFloor,
    slotWeight: 1 / maxHoldings
  };
}

class Simulator {
  constructor(config, dates, kind) {
    this.config = config;
    this.kind = kind;
    this.isMomentum = MOMENTUM_KINDS.has(kind);
    this.dates = dates;
    this.cash = config.initialCapital;
    this.positions = new Map();
    this.pendingEntries = new Map();
    this.equity = new Array(dates.length).fill(NaN);
    this.trades = [];
    this.executions = [];
    this.costs = { commission_krw: 0, sell_tax_krw: 0, slippage_krw: 0 };
    this.maxConcurrent = 0;
    this.filledEntries = 0;
    this.missedNoSlot = 0;
    this.cancelledStale = 0;
    this.eligibleSignals = 0;
    this.previousFeatures = null;
  }

  markClose(features) {
    let value = this.cash;
    for (const [ticker, position] of this.positions) {
      const mark = features.get(ticker)?.markClose;
      if (isPositive(mark)) value += position.qty * mark;
    }
    return value;
  }

  recordSell(ticker, basePrice, dayIndex, reason, signalIndex = null) {
    const position = this.positions.get(ticker);
    const fillPrice = basePrice * (1 - this.config.slippageRate);
    const notional = position.qty * fillPrice;
    const commission = notional * this.config.commissionRate;
    const tax = notional * this.config.sellTaxRate;
    const proceeds = notional - commission - tax;
    const slippage = position.qty * (basePrice - fillPrice);
    this.cash += proceeds;
    position.cashflow += proceeds;
    this.costs.commission_krw += commission;
    this.costs.sell_tax_krw += tax;
    this.costs.slippage_krw += slippage;
    this.executions.push({
      date: this.dates[dayIndex], ticker, side: 'SELL', qty: position.qty,
      base_price: basePrice, fill_price: fillPrice, reason,
      commission_krw: commission, sell_tax_krw: tax, slippage_krw: slippage
    });
    this.trades.push({
      trade_id: this.trades.length + 1, ticker,
      entry_signal_date: this.dates[position.signalIndex],
      entry_date: this.dates[position.entryIndex],
      exit_signal_date: signalIndex === null ? null : this.dates[signalIndex],
      exit_date: this.dates[dayIndex],
      holding_sessions_inclusive: dayIndex - position.entryIndex + 1,
      qty: position.qty, entry_fill_price: position.entryFill,
      exit_fill_price: fillPrice, initial_stop_price: position.stop,
      exit_reason: reason, net_pnl_krw: position.cashflow,
      net_return_pct_on_entry_cash: position.entryCost ? 100 * position.cashflow / position.entryCost : NaN,
      entry_cash_outlay_krw: position.entryCost
    });
    this.positions.delete(ticker);
  }

  buy(candidate, dayIndex, features, targetEquity) {
    const item = features.get(candidate.ticker);
    const basePrice = item?.open;
    if (!isPositive(basePrice)) return false;
    const fillPrice = basePrice * (1 + this.config.slippageRate);
    const unitOutlay = fillPrice * (1 + this.config.commissionRate);
    const candidateWeight = Number.isFinite(candidate.targetWeight) ? candidate.targetWeight : this.config.slotWeight;
    const positionTarget = candidateWeight * targetEquity;
    const qty = Math.min(
      Math.floor(positionTarget / unitOutlay),
      Math.floor(Math.max(0, this.cash) / unitOutlay)
    );
    if (qty < 1) return false;
    let stop = null;
    if (this.kind === 'E') {
      const atr = candidate.atr14;
      if (!isPositive(atr)) return false;
      stop = fillPrice - 2.5 * atr;
    }
    const notional = qty * fillPrice;
    const commission = notional * this.config.commissionRate;
    const outlay = notional + commission;
    this.cash -= outlay;
    this.positions.set(candidate.ticker, {
      ticker: candidate.ticker, qty, entryIndex: dayIndex,
      signalIndex: candidate.signalIndex, entryFill: fillPrice,
      entryCost: outlay, cashflow: -outlay, stop,
      exitPending: false, exitSignalIndex: null, exitReason: null
    });
    const slippage = qty * (fillPrice - basePrice);
    this.costs.commission_krw += commission;
    this.costs.slippage_krw += slippage;
    this.executions.push({
      date: this.dates[dayIndex], ticker: candidate.ticker, side: 'BUY', qty,
      base_price: basePrice, fill_price: fillPrice,
      reason: this.kind === 'E' ? 'E_ER20_PULLBACK_NEXT_TRADABLE_OPEN'
        : this.isMomentum ? 'MOMENTUM_REBALANCE_NEXT_TRADABLE_OPEN'
          : 'EMA50_200_GC_MOM50_POSITIVE_NEXT_TRADABLE_OPEN',
      commission_krw: commission, sell_tax_krw: 0, slippage_krw: slippage
    });
    this.filledEntries += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.positions.size);
    return true;
  }

  rebalancePosition(candidate, dayIndex, features, targetEquity) {
    const position = this.positions.get(candidate.ticker);
    if (!position) return this.buy(candidate, dayIndex, features, targetEquity);
    const item = features.get(candidate.ticker);
    const basePrice = item?.open;
    if (!item?.actual || !isPositive(basePrice)) return false;
    const targetWeight = Number.isFinite(candidate.targetWeight) ? candidate.targetWeight : this.config.slotWeight;
    const targetQty = Math.floor(targetWeight * targetEquity
      / (basePrice * (1 + this.config.slippageRate) * (1 + this.config.commissionRate)));
    const difference = targetQty - position.qty;
    if (difference === 0) return true;
    if (targetQty < 1) {
      this.recordSell(candidate.ticker, basePrice, dayIndex, 'MOMENTUM_REBALANCE_CLOSE_NEXT_OPEN', candidate.signalIndex);
      return true;
    }
    if (difference > 0) {
      const fillPrice = basePrice * (1 + this.config.slippageRate);
      const unitOutlay = fillPrice * (1 + this.config.commissionRate);
      const qty = Math.min(difference, Math.floor(Math.max(0, this.cash) / unitOutlay));
      if (qty < 1) return false;
      const notional = qty * fillPrice;
      const commission = notional * this.config.commissionRate;
      const outlay = notional + commission;
      const priorQty = position.qty;
      this.cash -= outlay;
      position.cashflow -= outlay;
      position.entryCost += outlay;
      position.entryFill = (position.entryFill * priorQty + fillPrice * qty) / (priorQty + qty);
      position.qty += qty;
      const slippage = qty * (fillPrice - basePrice);
      this.costs.commission_krw += commission;
      this.costs.slippage_krw += slippage;
      this.executions.push({
        date: this.dates[dayIndex], ticker: candidate.ticker, side: 'BUY', qty,
        base_price: basePrice, fill_price: fillPrice, reason: 'MOMENTUM_REBALANCE_ADD',
        commission_krw: commission, sell_tax_krw: 0, slippage_krw: slippage
      });
      return true;
    }
    const qty = -difference;
    const fillPrice = basePrice * (1 - this.config.slippageRate);
    const notional = qty * fillPrice;
    const commission = notional * this.config.commissionRate;
    const tax = notional * this.config.sellTaxRate;
    const proceeds = notional - commission - tax;
    const slippage = qty * (basePrice - fillPrice);
    this.cash += proceeds;
    position.cashflow += proceeds;
    position.qty -= qty;
    this.costs.commission_krw += commission;
    this.costs.sell_tax_krw += tax;
    this.costs.slippage_krw += slippage;
    this.executions.push({
      date: this.dates[dayIndex], ticker: candidate.ticker, side: 'SELL', qty,
      base_price: basePrice, fill_price: fillPrice, reason: 'MOMENTUM_REBALANCE_TRIM',
      commission_krw: commission, sell_tax_krw: tax, slippage_krw: slippage
    });
    return true;
  }

  score(features) {
    if (this.kind === 'E') return features.rs60;
    if (this.isMomentum) return features.momentumReturn;
    return features.mom50;
  }

  enqueueSignals(dayIndex, features, queueEntries = true) {
    for (const [ticker, item] of features) {
      const signal = this.kind === 'E' ? item.signalE : this.isEligibleStrategy1(item);
      if (!signal) continue;
      this.eligibleSignals += 1;
      if (!queueEntries) continue;
      if (this.positions.has(ticker) || this.pendingEntries.has(ticker)) continue;
      const score = this.score(item);
      if (!Number.isFinite(score)) continue;
      this.pendingEntries.set(ticker, {
        ticker, signalIndex: dayIndex, score,
        atr14: item.atr14
      });
    }
  }

  isEligibleStrategy1(item) {
    const marketAllowed = this.config.universe === 'KRX 전체' || item.market === this.config.universe;
    const capAllowed = Number.isFinite(item.marketCap) && item.marketCap >= this.config.strategyCapFloor;
    const liquidityValue = this.config.turnoverMode === 'avg20' ? item.avgTurn20 : item.turnover;
    const liquidityAllowed = Number.isFinite(liquidityValue) && liquidityValue >= this.config.minTurnover;
    return marketAllowed && capAllowed && liquidityAllowed && item.signal1;
  }

  isEligibleE(item) {
    const marketAllowed = this.config.universe === 'KRX 전체' || item.market === this.config.universe;
    const capAllowed = Number.isFinite(item.marketCap) && item.marketCap >= this.config.strategyCapFloor;
    const liquidityValue = this.config.turnoverMode === 'avg20' ? item.avgTurn20 : item.turnover;
    const liquidityAllowed = Number.isFinite(liquidityValue) && liquidityValue >= this.config.minTurnover;
    return marketAllowed && capAllowed && liquidityAllowed && item.signalE;
  }

  isEligibleMomentum(item) {
    const marketAllowed = this.config.universe === 'KRX 전체' || item.market === this.config.universe;
    const capAllowed = Number.isFinite(item.marketCap) && item.marketCap >= this.config.strategyCapFloor;
    const liquidityValue = this.config.turnoverMode === 'avg20' ? item.avgTurn20 : item.turnover;
    const liquidityAllowed = Number.isFinite(liquidityValue) && liquidityValue >= this.config.minTurnover;
    return item.actual && marketAllowed && capAllowed && liquidityAllowed && Number.isFinite(item.momentumReturn);
  }

  isRebalanceDate(dayIndex) {
    const current = this.dates[dayIndex];
    const next = this.dates[dayIndex + 1];
    if (!current || !next) return false;
    if (this.config.rebalance === 'monthly') return current.slice(0, 7) !== next.slice(0, 7);
    if (this.config.rebalance === 'quarterly') {
      const quarterKey = (date) => `${date.slice(0, 4)}-${Math.floor((Number(date.slice(5, 7)) - 1) / 3)}`;
      return quarterKey(current) !== quarterKey(next);
    }
    const isoWeekKey = (date) => {
      const day = new Date(`${date}T00:00:00Z`);
      day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
      const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
      const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
      return `${day.getUTCFullYear()}-${week}`;
    };
    return isoWeekKey(current) !== isoWeekKey(next);
  }

  selectMomentumTargets(dayIndex, features) {
    let eligible = [...features.values()].filter((item) => this.isEligibleMomentum(item));
    if (this.kind === 'MOM_TOPN' && this.config.weightMode === 'inverse-vol') {
      eligible = eligible.filter((item) => Number.isFinite(item.volatility) && item.volatility > 0);
    }
    let selected;
    let targetCount;
    if (this.kind === 'MOM_LOWVOL') {
      const momentumPool = eligible
        .filter((item) => item.momentumReturn > 0 && Number.isFinite(item.volatility))
        .sort((a, b) => b.momentumReturn - a.momentumReturn || a.ticker.localeCompare(b.ticker))
        .slice(0, this.config.lowVolCandidateCount);
      selected = momentumPool.sort((a, b) => a.volatility - b.volatility || a.ticker.localeCompare(b.ticker));
      targetCount = Math.min(this.config.lowVolHoldings, this.config.maxHoldings);
    } else {
      if (this.kind === 'MOM_12_1') eligible = eligible.filter((item) => item.momentumReturn > this.config.momentumFloor);
      if (this.kind === 'MOM_DUAL') eligible = eligible.filter((item) => item.absoluteMomentumReturn > this.config.absoluteMomentumFloor);
      eligible.sort((a, b) => b.momentumReturn - a.momentumReturn || a.ticker.localeCompare(b.ticker));
      selected = eligible;
      targetCount = this.kind === 'MOM_12_1' ? this.config.maxHoldings
        : Math.min(this.config.topN, this.config.maxHoldings);
    }
    selected = selected.slice(0, targetCount);
    if (!selected.length) return [];

    let rawWeights = selected.map(() => 1);
    if (this.kind === 'MOM_TOPN' && this.config.weightMode === 'inverse-vol') {
      rawWeights = selected.map((item) => 1 / Math.max(Number.isFinite(item.volatility) ? item.volatility : 0, 0.0001));
    }
    const totalWeight = rawWeights.reduce((sum, weight) => sum + weight, 0);
    return selected.map((item, index) => ({
      ticker: item.ticker,
      signalIndex: dayIndex,
      score: this.kind === 'MOM_LOWVOL' ? -item.volatility : item.momentumReturn,
      targetWeight: rawWeights[index] / totalWeight,
      atr14: item.atr14
    }));
  }

  applyMomentumTargets(dayIndex, features) {
    const targets = this.selectMomentumTargets(dayIndex, features);
    const targetTickers = new Set(targets.map((item) => item.ticker));
    for (const [ticker, position] of this.positions) {
      if (targetTickers.has(ticker)) {
        position.exitPending = false;
        position.exitSignalIndex = null;
        position.exitReason = null;
      } else {
        position.exitPending = true;
        position.exitSignalIndex = dayIndex;
        position.exitReason = 'MOMENTUM_REBALANCE_EXIT_NEXT_OPEN';
      }
    }
    this.pendingEntries.clear();
    for (const target of targets) this.pendingEntries.set(target.ticker, target);
    this.eligibleSignals += targets.length;
  }

  processDay(dayIndex, features) {
    const date = this.dates[dayIndex];
    if (dayIndex === 0) {
      this.equity[dayIndex] = this.cash;
      if (this.isMomentum) {
        if (dayIndex < this.dates.length - 1) this.applyMomentumTargets(dayIndex, features);
      } else this.enqueueSignals(dayIndex, features);
      this.previousFeatures = features;
      return;
    }
    const signalIndex = dayIndex - 1;
    const targetEquity = this.markClose(this.previousFeatures || features);

    // Existing exits take priority and execute at the first tradable open.
    for (const [ticker, position] of [...this.positions]) {
      const item = features.get(ticker);
      if (!item?.actual) continue;
      if (this.kind === 'E') {
        if (item.open <= position.stop) {
          this.recordSell(ticker, item.open, dayIndex, 'STOP_GAP_OPEN', position.exitSignalIndex);
        } else if (position.exitPending) {
          this.recordSell(ticker, item.open, dayIndex, 'EMA20_CLOSE_BREAK_NEXT_OPEN', position.exitSignalIndex);
        } else if (item.low <= position.stop) {
          this.recordSell(ticker, position.stop, dayIndex, 'STOP_INTRADAY', null);
        }
      } else if (position.exitPending) {
        this.recordSell(ticker, item.open, dayIndex, position.exitReason || 'RSI_OR_EMA_DEATH_CROSS_NEXT_OPEN', position.exitSignalIndex);
      }
    }

    const ready = [];
    for (const [ticker, candidate] of [...this.pendingEntries]) {
      if (this.positions.has(ticker) && !this.isMomentum) {
        this.pendingEntries.delete(ticker);
        continue;
      }
      if (this.isMomentum && candidate.signalIndex < signalIndex) {
        this.pendingEntries.delete(ticker);
        this.cancelledStale += 1;
        continue;
      }
      if (this.kind === 'EMA_MOM' && candidate.signalIndex < signalIndex) {
        const previous = this.previousFeatures?.get(ticker);
        if (!previous || !(previous.ema50 > previous.ema200 && previous.mom50 > 0)) {
          this.pendingEntries.delete(ticker);
          this.cancelledStale += 1;
          continue;
        }
      }
      const item = features.get(ticker);
      if (dayIndex < this.dates.length - 1 && item?.actual) ready.push(candidate);
    }
    ready.sort((a, b) => b.score - a.score || a.signalIndex - b.signalIndex || a.ticker.localeCompare(b.ticker));
    for (const candidate of ready) {
      const alreadyHeld = this.positions.has(candidate.ticker);
      if (!alreadyHeld && this.positions.size >= this.config.maxHoldings) {
        this.missedNoSlot += 1;
        this.pendingEntries.delete(candidate.ticker);
        continue;
      }
      const executed = this.isMomentum
        ? this.rebalancePosition(candidate, dayIndex, features, targetEquity)
        : this.buy(candidate, dayIndex, features, targetEquity);
      if (executed) this.pendingEntries.delete(candidate.ticker);
    }

    // Close-based exits are generated only from a valid tradable bar.
    for (const [ticker, position] of [...this.positions]) {
      const item = features.get(ticker);
      if (!item?.actual) continue;
      if (this.kind === 'E') {
        if (dayIndex === position.entryIndex && item.low <= position.stop) {
          this.recordSell(ticker, position.stop, dayIndex, 'STOP_ENTRY_DAY_INTRADAY', null);
          continue;
        }
        if (Number.isFinite(item.ema20) && item.close < item.ema20) {
          if (!position.exitPending) position.exitSignalIndex = dayIndex;
          position.exitPending = true;
        }
      } else if (this.kind === 'EMA_MOM') {
        const rsiHit = Number.isFinite(item.rsi14) && item.rsi14 > 70;
        const crossHit = item.emaCrossDown;
        if (rsiHit || crossHit) {
          if (!position.exitPending) {
            position.exitSignalIndex = dayIndex;
            position.exitReason = rsiHit && crossHit
              ? 'RSI14_GT_70_AND_EMA50_200_DEATH_CROSS'
              : rsiHit ? 'RSI14_GT_70_NEXT_OPEN' : 'EMA50_200_DEATH_CROSS_STOP_NEXT_OPEN';
          }
          position.exitPending = true;
        }
      }
    }

    this.maxConcurrent = Math.max(this.maxConcurrent, this.positions.size);
    this.equity[dayIndex] = this.markClose(features);
    if (this.isMomentum) {
      if (dayIndex < this.dates.length - 1 && this.isRebalanceDate(dayIndex)) this.applyMomentumTargets(dayIndex, features);
    } else this.enqueueSignals(dayIndex, features, dayIndex < this.dates.length - 1);
    this.previousFeatures = features;
  }

  finalize(features) {
    const last = this.dates.length - 1;
    for (const [ticker] of [...this.positions]) {
      const item = features.get(ticker);
      if (item?.actual && isPositive(item.close)) this.recordSell(ticker, item.close, last, 'END_OF_TEST_CLOSE', null);
    }
    this.equity[last] = this.markClose(features);
  }

  summary() {
    const endCapital = this.equity[this.equity.length - 1];
    const netReturn = endCapital / this.config.initialCapital - 1;
    const elapsed = (Date.parse(`${this.dates[this.dates.length - 1]}T00:00:00Z`)
      - Date.parse(`${this.dates[0]}T00:00:00Z`)) / 86_400_000 / 365.25;
    const cagr = endCapital > 0 && elapsed > 0 ? (endCapital / this.config.initialCapital) ** (1 / elapsed) - 1 : -1;
    let peak = -Infinity;
    let maxDrawdown = 0;
    for (const value of this.equity) {
      peak = Math.max(peak, value);
      maxDrawdown = Math.min(maxDrawdown, value / peak - 1);
    }
    const stockPnl = new Map();
    let winningTrades = 0;
    let grossWins = 0;
    let grossLosses = 0;
    for (const trade of this.trades) {
      stockPnl.set(trade.ticker, (stockPnl.get(trade.ticker) || 0) + trade.net_pnl_krw);
      if (trade.net_pnl_krw > 0) {
        winningTrades += 1;
        grossWins += trade.net_pnl_krw;
      } else if (trade.net_pnl_krw < 0) {
        grossLosses += -trade.net_pnl_krw;
      }
    }
    const returns = [];
    for (let i = 1; i < this.equity.length; i += 1) returns.push(this.equity[i] / this.equity[i - 1] - 1);
    const mean = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : NaN;
    const variance = returns.length > 1
      ? returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1)
      : NaN;
    const std = Math.sqrt(variance);
    const sharpe = Number.isFinite(std) && std > 0 ? Math.sqrt(252) * mean / std : null;
    const totalCost = Object.values(this.costs).reduce((sum, value) => sum + value, 0);
    const openPositions = [...this.positions.values()].map((position) => {
      const mark = this.previousFeatures?.get(position.ticker)?.markClose;
      return {
        ticker: position.ticker, qty: position.qty,
        entry_signal_date: this.dates[position.signalIndex],
        entry_date: this.dates[position.entryIndex],
        last_mark_price: Number.isFinite(mark) ? mark : null,
        initial_stop_price: position.stop,
        exit_pending: position.exitPending,
        unrealized_pnl_before_exit_costs_krw: Number.isFinite(mark) ? position.qty * mark - position.entryCost : null
      };
    });
    return {
      strategy: STRATEGY_NAMES[this.kind] || this.kind,
      strategyKind: this.kind,
      netReturnPct: 100 * netReturn,
      endingCapitalKrw: endCapital,
      cagrPct: 100 * cagr,
      maxDrawdownPct: 100 * maxDrawdown,
      winRatePct: this.trades.length ? 100 * winningTrades / this.trades.length : null,
      profitableStockCount: [...stockPnl.values()].filter((value) => value > 0).length,
      tradedStockCount: stockPnl.size,
      closedRoundTrips: this.trades.length,
      profitFactor: grossLosses > 0 ? grossWins / grossLosses : (grossWins > 0 ? null : null),
      sharpeDailyAnnualized: sharpe,
      costs: { ...this.costs, total_cost_krw: totalCost },
      openPositionsAtEnd: openPositions.length,
      openUnrealizedPnlBeforeExitCostsKrw: openPositions.reduce((sum, item) => sum + (item.unrealized_pnl_before_exit_costs_krw || 0), 0),
      eligibleSignalDaysTickerCount: this.eligibleSignals,
      filledEntries: this.filledEntries,
      missedFirstOpenFullSlots: this.missedNoSlot,
      cancelledStaleEntries: this.cancelledStale,
      maxConcurrentHoldings: this.maxConcurrent,
      equity: this.equity.slice(),
      trades: this.trades.slice(),
      executions: this.executions.slice(),
      openPositions
    };
  }
}

function normalizeBenchmark(input) {
  const byDate = new Map();
  for (const row of input || []) {
    const date = String(row.date || '');
    const market = String(row.market || '').toUpperCase();
    const close = num(row.close);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !['KOSPI', 'KOSDAQ'].includes(market) || !isPositive(close)) {
      throw new BacktestError('invalid-data', '비교지수 파일 형식을 확인할 수 없습니다.');
    }
    if (!byDate.has(date)) byDate.set(date, {});
    if (byDate.get(date)[market] !== undefined) throw new BacktestError('invalid-data', '비교지수에 날짜 중복이 있습니다.');
    byDate.get(date)[market] = close;
  }
  const dates = [...byDate.keys()].sort();
  for (const date of dates) {
    if (!isPositive(byDate.get(date).KOSPI) || !isPositive(byDate.get(date).KOSDAQ)) {
      throw new BacktestError('invalid-data', 'KOSPI·KOSDAQ 비교지수 날짜가 맞지 않습니다.');
    }
  }
  return { dates, byDate };
}

async function* asAsyncIterable(rows) {
  if (rows && typeof rows[Symbol.asyncIterator] === 'function') {
    yield* rows;
    return;
  }
  if (rows && typeof rows[Symbol.iterator] === 'function') {
    yield* rows;
    return;
  }
  throw new BacktestError('invalid-data', '이력 데이터 스트림을 읽을 수 없습니다.');
}

export async function runBacktest({ rows, benchmarkRows, manifest, config = {}, onProgress = () => {} }) {
  if (!manifest || manifest.schema_version !== 1 || !manifest.history || !manifest.benchmark) {
    throw new BacktestError('invalid-data', '백테스트 manifest를 확인할 수 없습니다.');
  }
  const benchmark = normalizeBenchmark(benchmarkRows);
  const validated = validateConfig(config, manifest, benchmark.dates);
  const stopIndex = benchmark.dates.findIndex((date) => date >= validated.end);
  const dateIndexByDate = new Map(benchmark.dates.map((date, index) => [date, index]));
  const benchmarkReturn = new Map();
  for (let i = 60; i < benchmark.dates.length; i += 1) {
    const date = benchmark.dates[i];
    const prior = benchmark.dates[i - 60];
    const values = {};
    for (const market of ['KOSPI', 'KOSDAQ']) {
      values[market] = benchmark.byDate.get(date)[market] / benchmark.byDate.get(prior)[market] - 1;
    }
    benchmarkReturn.set(date, values);
  }
  const allTestDates = benchmark.dates.filter((date) => date >= validated.start && date <= validated.end);
  const testIndex = new Map(allTestDates.map((date, index) => [date, index]));
  const simulator = new Simulator(validated, allTestDates, validated.kind);
  const states = new Map();
  let nextRow = null;
  let lastKey = null;
  let previousFeatures = null;
  let rowsSeen = 0;
  const iterator = asAsyncIterable(rows)[Symbol.asyncIterator]();
  const getNext = async () => {
    const next = await iterator.next();
    if (next.done) return null;
    const row = next.value;
    const date = String(row.date || '');
    const ticker = String(row.ticker || '').trim().toUpperCase();
    const key = `${date}\u0000${ticker}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[A-Z0-9]{6}$/.test(ticker)) {
      throw new BacktestError('invalid-data', '이력에 날짜 또는 종목코드 형식 오류가 있습니다.');
    }
    if (lastKey !== null && key <= lastKey) throw new BacktestError('invalid-data', '이력 정렬 또는 중복 검증에 실패했습니다.');
    lastKey = key;
    if (!dateIndexByDate.has(date)) throw new BacktestError('invalid-data', '이력 날짜가 검증된 거래일과 일치하지 않습니다.');
    rowsSeen += 1;
    return row;
  };
  nextRow = await getNext();

  const maxDateIndex = stopIndex < 0 ? benchmark.dates.length - 1 : stopIndex;
  for (let d = 0; d <= maxDateIndex; d += 1) {
    const date = benchmark.dates[d];
    const dailyRows = new Map();
    while (nextRow && nextRow.date === date) {
      const ticker = String(nextRow.ticker).trim().toUpperCase();
      if (dailyRows.has(ticker)) throw new BacktestError('invalid-data', '같은 날짜에 중복 종목이 있습니다.');
      dailyRows.set(ticker, nextRow);
      nextRow = await getNext();
    }
    if (nextRow && nextRow.date < date) throw new BacktestError('invalid-data', '이력 날짜 순서가 올바르지 않습니다.');

    for (const [ticker, row] of dailyRows) {
      const market = String(row.market || '').toUpperCase();
      if (!['KOSPI', 'KOSDAQ'].includes(market)) throw new BacktestError('invalid-data', '이력 시장 구분을 확인할 수 없습니다.');
      if (!states.has(ticker)) {
        states.set(ticker, makeTickerState(ticker, market, validated.momentumWindow, validated.volatilityLookback));
      }
    }
    const dailyFeatures = new Map();
    const benchReturns = benchmarkReturn.get(date) || {};
    for (const [ticker, state] of states) {
      const row = dailyRows.get(ticker) || null;
      const item = updateTickerForDate(state, row, benchReturns[state.market], validated);
      const marketAllowed = validated.universe === 'KRX 전체' || item.market === validated.universe;
      const capAllowed = Number.isFinite(item.marketCap) && item.marketCap >= validated.strategyCapFloor;
      const liquidityValue = validated.turnoverMode === 'avg20' ? item.avgTurn20 : item.turnover;
      const liquidityAllowed = Number.isFinite(liquidityValue) && liquidityValue >= validated.minTurnover;
      if (validated.kind === 'E') item.signalE = item.signalE && marketAllowed && capAllowed && liquidityAllowed;
      else item.signal1 = item.signal1 && marketAllowed && capAllowed && liquidityAllowed;
      dailyFeatures.set(ticker, item);
    }

    if (testIndex.has(date)) {
      const index = testIndex.get(date);
      simulator.processDay(index, dailyFeatures);
      previousFeatures = dailyFeatures;
    }
    if (d % 50 === 0 || d === maxDateIndex) {
      onProgress({ phase: 'calculating', current: d + 1, total: maxDateIndex + 1, date });
    }
  }
  if (nextRow && nextRow.date <= validated.end) throw new BacktestError('invalid-data', '종료일 이후 이력 행이 예상과 다릅니다.');
  if (!rowsSeen) throw new BacktestError('invalid-data', '이력 파일에 종목 데이터가 없습니다.');

  simulator.finalize(previousFeatures || new Map());
  const result = simulator.summary();
  const firstKOSPI = benchmark.byDate.get(validated.start).KOSPI;
  const lastKOSPI = benchmark.byDate.get(validated.end).KOSPI;
  const benchmarkReturnPct = 100 * (lastKOSPI / firstKOSPI - 1);
  const benchmarkCurve = allTestDates.map((date) => 100 * (benchmark.byDate.get(date).KOSPI / firstKOSPI));
  const returnPackage = {
    period: { start: validated.start, end: validated.end, sessions: allTestDates.length },
    config: {
      kind: validated.kind, universe: validated.universe,
      marketCapFloorKrw: validated.strategyCapFloor,
      turnoverMode: validated.turnoverMode, minTurnoverKrw: validated.minTurnover,
      maxHoldings: validated.maxHoldings, slotWeightPct: 100 * validated.slotWeight,
      momentumLookback: validated.momentumLookback, momentumSkip: validated.momentumSkip,
      momentumFloor: validated.momentumFloor, absoluteMomentumFloor: validated.absoluteMomentumFloor,
      topN: validated.topN, lowVolCandidateCount: validated.lowVolCandidateCount,
      lowVolHoldings: validated.lowVolHoldings, volatilityLookback: validated.volatilityLookback,
      rebalance: validated.rebalance, weightMode: validated.weightMode,
      initialCapitalKrw: validated.initialCapital,
      commissionBps: 10_000 * validated.commissionRate,
      slippageBps: 10_000 * validated.slippageRate,
      sellTaxBps: 10_000 * validated.sellTaxRate
    },
    summary: { ...result, kospiPriceReturnPct: benchmarkReturnPct },
    chart: {
      dates: allTestDates,
      equityKrw: result.equity,
      benchmarkGrowthPct: benchmarkCurve,
      initialCapitalKrw: validated.initialCapital
    },
    dataQuality: {
      rowCount: manifest.history.rows,
      currentListedTickers: manifest.history.current_listed_tickers,
      archiveStart: manifest.history.first_date,
      archiveEnd: manifest.history.last_date,
      invalidOrUnusableOhlcRows: manifest.history.invalid_or_unusable_ohlc_rows,
      benchmarkRows: manifest.benchmark.rows,
      sha256Verified: true
    }
  };
  onProgress({ phase: 'complete', current: maxDateIndex + 1, total: maxDateIndex + 1, date: validated.end });
  return returnPackage;
}

export const backtestDefaults = Object.freeze({
  ...DEFAULT_RANGE,
  initialCapital: INITIAL_CAPITAL_DEFAULT,
  maxHoldings: MAX_HOLDINGS,
  commissionBps: 1.5,
  slippageBps: 10,
  sellTaxBps: 18
});
