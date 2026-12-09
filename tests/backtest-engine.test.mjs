import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest, BacktestError } from '../backtest-engine.js';

const dates = ['2021-12-08', '2021-12-09', '2021-12-10'];
const benchmarkRows = dates.flatMap((date, index) => [
  { date, market: 'KOSPI', close: [100, 101, 110][index] },
  { date, market: 'KOSDAQ', close: [800, 805, 810][index] }
]);
const manifest = {
  schema_version: 1,
  default_test_period: { start: '2021-12-08', end: '2026-12-04' },
  history: {
    rows: 3,
    current_listed_tickers: 1,
    first_date: '2021-01-04',
    last_date: '2026-12-04',
    invalid_or_unusable_ohlc_rows: 1,
    shards: { 2021: { rows: 3 } }
  },
  benchmark: { rows: 2 }
};
const rows = [
  { date: dates[0], ticker: '000001', market: 'KOSPI', open: 0, high: 0, low: 0, close: 100, turnover_krw: 0, market_cap_krw: 300_000_000_000 },
  { date: dates[1], ticker: '000001', market: 'KOSPI', open: 100, high: 102, low: 99, close: 101, turnover_krw: 1_000_000_000, market_cap_krw: 300_000_000_000 },
  { date: dates[2], ticker: '000001', market: 'KOSPI', open: 101, high: 111, low: 100, close: 110, turnover_krw: 2_000_000_000, market_cap_krw: 300_000_000_000 }
];

function config(overrides = {}) {
  return {
    kind: 'EMA_MOM',
    start: dates[0],
    end: dates[2],
    initialCapital: 100_000_000,
    marketCapFloor: 200_000_000_000,
    minTurnover: 1_000_000_000,
    turnoverMode: 'daily',
    maxHoldings: 5,
    ...overrides
  };
}

test('calculates a no-signal backtest and reports KOSPI as context, not a hurdle', async () => {
  const result = await runBacktest({ rows, benchmarkRows, manifest, config: config() });
  assert.equal(result.period.start, dates[0]);
  assert.equal(result.period.end, dates[2]);
  assert.equal(result.period.sessions, 3);
  assert.equal(result.config.universe, 'KRX 전체');
  assert.equal(result.summary.netReturnPct, 0);
  assert.equal(result.summary.endingCapitalKrw, 100_000_000);
  assert.equal(result.summary.winRatePct, null);
  assert.equal(result.summary.profitableStockCount, 0);
  assert.equal(result.summary.tradedStockCount, 0);
  assert.ok(Math.abs(result.summary.kospiPriceReturnPct - 10) < 1e-9);
  assert.equal(result.dataQuality.sha256Verified, true);
  assert.equal(result.dataQuality.invalidOrUnusableOhlcRows, 1);
});

test('keeps Strategy E separate and applies its 5,000억원 minimum capitalization', async () => {
  const result = await runBacktest({ rows, benchmarkRows, manifest, config: config({ kind: 'E', marketCapFloor: 200_000_000_000 }) });
  assert.equal(result.config.kind, 'E');
  assert.equal(result.config.marketCapFloorKrw, 500_000_000_000);
  assert.equal(result.summary.strategyKind, 'E');
});

test('rejects periods outside the verified window and unsorted history', async () => {
  await assert.rejects(
    runBacktest({ rows, benchmarkRows, manifest, config: config({ start: '2020-01-01' }) }),
    (error) => error instanceof BacktestError && error.code === 'outside-verified-range'
  );
  const unsortedRows = [rows[1], rows[0], rows[2]];
  await assert.rejects(
    runBacktest({ rows: unsortedRows, benchmarkRows, manifest, config: config() }),
    (error) => error instanceof BacktestError && error.code === 'invalid-data'
  );
});
