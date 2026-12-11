import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { loadPrivateBacktestArchive } from '../krx-backtest-data.js';
import { clearWorkerSessionToken, setWorkerSessionToken } from '../worker-client.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const HISTORY_HEADER = 'date,ticker,market,open,high,low,close,turnover_krw,market_cap_krw';
const BENCHMARK_HEADER = 'date,market,close';
const SESSION_TOKEN = 'archive_fixture_session.signature';
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const arrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

function responseForBuffer(buffer, contentType = 'application/octet-stream') {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => name.toLowerCase() === 'content-type' ? contentType : null },
    async arrayBuffer() { return arrayBuffer(buffer); }
  };
}

function makeFixture({ badHash = false } = {}) {
  const historyCsv = `${HISTORY_HEADER}\n2021-01-04,000001,KOSPI,100,101,99,100,1000,100000000000\n2021-01-05,000001,KOSPI,101,102,100,101,2000,100500000000\n`;
  const compressedHistory = gzipSync(Buffer.from(historyCsv, 'utf8'));
  const benchmarkCsv = `${BENCHMARK_HEADER}\n2021-01-04,KOSDAQ,800\n2021-01-04,KOSPI,100\n2021-01-05,KOSDAQ,810\n2021-01-05,KOSPI,101\n`;
  const benchmarkBuffer = Buffer.from(benchmarkCsv, 'utf8');
  const manifest = {
    schema_version: 1,
    history: {
      first_date: '2021-01-04',
      last_date: '2021-01-05',
      fields: ['date', 'ticker', 'market', 'open', 'high', 'low', 'close', 'turnover_krw', 'market_cap_krw'],
      shards: {
        2021: {
          path: 'history/2021.csv.gz',
          rows: 2,
          bytes: compressedHistory.byteLength,
          sha256: badHash ? '0'.repeat(64) : sha256(compressedHistory)
        }
      }
    },
    benchmark: {
      path: 'benchmark.csv',
      rows: 4,
      bytes: benchmarkBuffer.byteLength,
      sha256: sha256(benchmarkBuffer)
    }
  };
  const manifestEnvelope = {
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64')
  };
  return { manifest, manifestEnvelope, compressedHistory, benchmarkBuffer };
}

function installMockFetch(fixture, calls) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const path = JSON.parse(options.body || '{}').path;
    if (String(url) !== 'https://krx-worker-password-prototype.dydgml5522.workers.dev/api/krx/file') {
      return { ok: false, status: 404 };
    }
    if (path === 'data/backtest/manifest.json') {
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'application/json' : null },
        async json() { return fixture.manifestEnvelope; }
      };
    }
    if (path === 'data/backtest/benchmark.csv') return responseForBuffer(fixture.benchmarkBuffer);
    if (path === 'data/backtest/history/2021.csv.gz') return responseForBuffer(fixture.compressedHistory);
    return { ok: false, status: 404, async json() { return {}; } };
  };
  return () => { globalThis.fetch = originalFetch; };
}

test('loads verified manifest, benchmark and gzip history with raw Accept and streams parsed rows', async () => {
  const fixture = makeFixture();
  const calls = [];
  const restore = installMockFetch(fixture, calls);
  setWorkerSessionToken(SESSION_TOKEN);
  try {
    const progress = [];
    const archive = await loadPrivateBacktestArchive({
      end: '2021-01-05',
      onProgress: (event) => progress.push(event)
    });
    const rows = [];
    for await (const row of archive.rows) rows.push(row);

    assert.equal(archive.manifest.schema_version, 1);
    assert.equal(archive.benchmarkRows.length, 4);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].ticker, '000001');
    assert.equal(rows[1].close, '101');
    assert.ok(progress.some((item) => item.phase === 'history-ready' && item.rows === 2));
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.url, 'https://krx-worker-password-prototype.dydgml5522.workers.dev/api/krx/file');
      assert.equal(call.options.cache, 'no-store');
      assert.equal(call.options.credentials, 'omit');
      assert.equal(call.options.mode, 'cors');
      assert.equal(call.options.headers.Authorization, `Bearer ${SESSION_TOKEN}`);
      assert.equal(call.options.headers['Content-Type'], 'application/json');
    }
    assert.equal(calls[1].options.headers.Accept, 'application/vnd.github.raw');
    assert.equal(calls[2].options.headers.Accept, 'application/vnd.github.raw');
  } finally {
    clearWorkerSessionToken();
    restore();
  }
});

test('rejects gzip archive when its manifest SHA-256 does not match', async () => {
  const fixture = makeFixture({ badHash: true });
  const calls = [];
  const restore = installMockFetch(fixture, calls);
  setWorkerSessionToken(SESSION_TOKEN);
  try {
    const archive = await loadPrivateBacktestArchive({ end: '2021-01-05' });
    await assert.rejects(async () => {
      for await (const row of archive.rows) void row;
    }, (error) => error.code === 'integrity');
  } finally {
    clearWorkerSessionToken();
    restore();
  }
});

test('maps an unauthenticated Worker session to a safe error without exposing response details', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 401, async text() { return 'sensitive body'; } });
  setWorkerSessionToken(SESSION_TOKEN);
  try {
    await assert.rejects(loadPrivateBacktestArchive(), (error) => {
      assert.equal(error.code, 'unauthorized');
      assert.equal(error.message.includes('sensitive body'), false);
      return true;
    });
  } finally {
    clearWorkerSessionToken();
    globalThis.fetch = originalFetch;
  }
});
