import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createKrxDataClient,
  KrxDataError,
  normalizeLatestSnapshot,
  mountKrxPrivateDataPanel,
  krxPrivateDataConfig
} from '../krx-private-data.js';
import { clearWorkerSessionToken, setWorkerSessionToken } from '../worker-client.js';

const toBase64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const SESSION_TOKEN = 'snapshot_fixture_session.signature';
const okResponse = (payload) => ({
  ok: true,
  status: 200,
  async json() {
    return { type: 'file', encoding: 'base64', content: toBase64(JSON.stringify(payload)) };
  }
});

function record(market, date, code, extra = {}) {
  return {
    date,
    code,
    name: `${market} 종목 ${code}`,
    market,
    open: 100,
    high: 120,
    low: 90,
    close: 110,
    volume: 1000,
    turnover_krw: 110000,
    market_cap_krw: 1200000,
    ...extra
  };
}

function fixturePayload() {
  return {
    source: 'KRX',
    status: 'data_only',
    generated_at_utc: '2026-12-08T07:00:00Z',
    generated_at_kst: '2026-12-08T16:00:00+09:00',
    markets: {
      KOSPI: {
        date: '2026-12-08',
        records: [record('KOSPI', '2026-12-08', '000001', { name: '삼성전자' })],
        sanitized_invalid_or_duplicate_rows: 0
      },
      KOSDAQ: {
        date: '2026-12-07',
        records: [record('KOSDAQ', '2026-12-07', '000002', { name: '테스트 코스닥' })],
        sanitized_invalid_or_duplicate_rows: 2
      }
    }
  };
}

test('fetches the default data/latest.json through a memory-only Worker bearer and decodes Unicode UTF-8', async () => {
  let calledUrl;
  let calledOptions;
  const client = createKrxDataClient(async (url, options) => {
    calledUrl = url;
    calledOptions = options;
    return okResponse(fixturePayload());
  });
  setWorkerSessionToken(SESSION_TOKEN);
  let result;
  try {
    result = await client.fetchLatest();
  } finally {
    clearWorkerSessionToken();
  }

  assert.equal(krxPrivateDataConfig.repository, 'moodblanc/krx-strategy-private-data');
  assert.equal(krxPrivateDataConfig.defaultPath, 'data/latest.json');
  assert.equal(calledUrl, 'https://krx-worker-password-prototype.dydgml5522.workers.dev/api/krx/file');
  assert.equal(JSON.parse(calledOptions.body).path, 'data/latest.json');
  assert.equal(calledOptions.headers.Authorization, `Bearer ${SESSION_TOKEN}`);
  assert.equal(calledOptions.headers.Accept, 'application/vnd.github+json');
  assert.equal(calledOptions.cache, 'no-store');
  assert.equal(calledOptions.credentials, 'omit');
  assert.equal(calledOptions.mode, 'cors');
  assert.equal(calledOptions.redirect, 'error');
  assert.equal(calledOptions.method, 'POST');
  assert.equal(result.markets.KOSPI.rows[0].cells[1], '삼성전자');
  assert.equal(result.markets.KOSPI.date, '2026-12-08');
  assert.equal(result.markets.KOSDAQ.date, '2026-12-07');
});

test('normalizes each collector market independently and keeps the actual market date', () => {
  const result = normalizeLatestSnapshot(fixturePayload());
  assert.deepEqual(Object.keys(result.markets), ['KOSPI', 'KOSDAQ']);
  assert.equal(result.markets.KOSPI.date, '2026-12-08');
  assert.equal(result.markets.KOSDAQ.date, '2026-12-07');
  assert.equal(result.markets.KOSPI.count, 1);
  assert.equal(result.markets.KOSDAQ.rows[0].date, '2026-12-07');
  assert.equal(result.markets.KOSPI.rows[0].cells.length, 9);
  assert.equal(result.markets.KOSPI.rows[0].cells[5], '110');
});

test('rejects incomplete market schemas, invalid dates, and records that conflict with their market date', () => {
  const missingMarket = fixturePayload();
  delete missingMarket.markets.KOSDAQ;
  assert.throws(() => normalizeLatestSnapshot(missingMarket), (error) => error.code === 'invalid-content');

  const impossibleDate = fixturePayload();
  impossibleDate.markets.KOSPI.date = '2026-02-30';
  assert.throws(() => normalizeLatestSnapshot(impossibleDate), (error) => error.code === 'invalid-content');

  const conflictingDate = fixturePayload();
  conflictingDate.markets.KOSDAQ.records[0].date = '2026-12-08';
  assert.throws(() => normalizeLatestSnapshot(conflictingDate), (error) => error.code === 'invalid-content');
});

test('rejects traversal paths and reports only generic Worker failures', async () => {
  const client = createKrxDataClient(async () => ({
    ok: false,
    status: 404,
    async json() { throw new Error('private payload and token detail'); }
  }));
  await assert.rejects(client.fetchLatest({ path: '../private.json' }), (error) => {
    assert.ok(error instanceof KrxDataError);
    assert.equal(error.code, 'invalid-path');
    assert.equal(error.message, 'invalid-path');
    return true;
  });
  await assert.rejects(client.fetchLatest(), (error) => {
    assert.equal(error.code, 'http');
    assert.equal(error.message.includes('private payload'), false);
    return true;
  });
});

test('network errors never expose the original exception text', async () => {
  const client = createKrxDataClient(async () => { throw new Error('secret-token: upstream private body'); });
  await assert.rejects(client.fetchLatest(), (error) => {
    assert.equal(error.code, 'network');
    assert.equal(error.message.includes('private body'), false);
    return true;
  });
});

class FakeElement {
  constructor(documentRef) {
    this.ownerDocument = documentRef;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.colSpan = 1;
  }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  removeEventListener(name) { this.listeners.delete(name); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  click(name = 'click') { return this.listeners.get(name)?.(); }
  querySelector(selector) { return this.lookup?.get(selector) || null; }
}

function makePanel() {
  const documentRef = { createElement: () => new FakeElement(documentRef) };
  const root = new FakeElement(documentRef);
  const selectors = [
    '[data-krx-path]', '[data-krx-load]', '[data-krx-clear]', '[data-krx-status]',
    '[data-krx-date="KOSPI"]', '[data-krx-count="KOSPI"]', '[data-krx-limit="KOSPI"]', '[data-krx-rows="KOSPI"]',
    '[data-krx-date="KOSDAQ"]', '[data-krx-count="KOSDAQ"]', '[data-krx-limit="KOSDAQ"]', '[data-krx-rows="KOSDAQ"]'
  ];
  root.lookup = new Map(selectors.map((selector) => [selector, new FakeElement(documentRef)]));
  root.querySelector = (selector) => root.lookup.get(selector) || null;
  root.ownerDocument = documentRef;
  root.lookup.get('[data-krx-path]').value = 'data/latest.json';
  return { root, elements: root.lookup };
}

test('panel renders untrusted strings with textContent and shows separate market dates', async () => {
  const { root, elements } = makePanel();
  const status = elements.get('[data-krx-status]');
  let receivedPath;
  const mounted = mountKrxPrivateDataPanel(root, {
    client: {
      async fetchLatest({ path }) {
        receivedPath = path;
        const payload = fixturePayload();
        payload.markets.KOSPI.records[0].name = '<img src=x onerror=alert(1)>';
        return normalizeLatestSnapshot(payload);
      }
    }
  });
  await elements.get('[data-krx-load]').click();

  assert.equal(receivedPath, 'data/latest.json');
  assert.equal(elements.get('[data-krx-date="KOSPI"]').textContent, '2026-12-08');
  assert.equal(elements.get('[data-krx-date="KOSDAQ"]').textContent, '2026-12-07');
  assert.equal(elements.get('[data-krx-count="KOSPI"]').textContent, '1');
  assert.equal(elements.get('[data-krx-count="KOSDAQ"]').textContent, '1');
  assert.equal(elements.get('[data-krx-rows="KOSPI"]').children[0].children[2].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(status.textContent.includes('백테스트는 별도 결과 패널에서 실행합니다'), true);

  elements.get('[data-krx-clear]').click();
  assert.equal(elements.get('[data-krx-date="KOSPI"]').textContent, '—');
  assert.equal(elements.get('[data-krx-date="KOSDAQ"]').textContent, '—');
  assert.equal(elements.get('[data-krx-count="KOSPI"]').textContent, '0');
  assert.equal(elements.get('[data-krx-rows="KOSPI"]').children.length, 0);
  assert.match(status.textContent, /표시 데이터를 지웠습니다/);
  mounted.destroy();
});

test('panel displays at most 100 rows per market and clearly reports the full count and limit', async () => {
  const { root, elements } = makePanel();
  const payload = fixturePayload();
  payload.markets.KOSPI.records = Array.from({ length: 101 }, (_, index) =>
    record('KOSPI', '2026-12-08', String(index + 1).padStart(6, '0')));
  payload.markets.KOSDAQ.records = Array.from({ length: 2 }, (_, index) =>
    record('KOSDAQ', '2026-12-07', String(index + 1).padStart(6, '0')));
  mountKrxPrivateDataPanel(root, { client: { async fetchLatest() { return normalizeLatestSnapshot(payload); } } });
  await elements.get('[data-krx-load]').click();

  assert.equal(elements.get('[data-krx-count="KOSPI"]').textContent, '101');
  assert.equal(elements.get('[data-krx-rows="KOSPI"]').children.length, 100);
  assert.match(elements.get('[data-krx-limit="KOSPI"]').textContent, /전체 101건/);
  assert.match(elements.get('[data-krx-limit="KOSPI"]').textContent, /앞의 100건만 표시/);
  assert.equal(elements.get('[data-krx-count="KOSDAQ"]').textContent, '2');
  assert.equal(elements.get('[data-krx-rows="KOSDAQ"]').children.length, 2);
  assert.equal(elements.get('[data-krx-limit="KOSDAQ"]').textContent, '');
});

test('failed panel request does not show confidential error payload', async () => {
  const { root, elements } = makePanel();
  const status = elements.get('[data-krx-status]');
  mountKrxPrivateDataPanel(root, {
    client: { async fetchLatest() { throw new Error('token-value confidential response body'); } }
  });
  await elements.get('[data-krx-load]').click();
  assert.equal(status.textContent.includes('confidential response body'), false);
  assert.equal(status.dataset.state, 'error');
});

test('static module and panel contain no persistence APIs, unsafe HTML insertion, or third-party resources', async () => {
  const moduleSource = await readFile(new URL('../krx-private-data.js', import.meta.url), 'utf8');
  const workerClientSource = await readFile(new URL('../worker-client.js', import.meta.url), 'utf8');
  const workerAuthSource = await readFile(new URL('../worker-auth.js', import.meta.url), 'utf8');
  const backtestDataSource = await readFile(new URL('../krx-backtest-data.js', import.meta.url), 'utf8');
  const backtestUiSource = await readFile(new URL('../backtest-ui.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(moduleSource, /localStorage|sessionStorage|document\.cookie|console\./i);
  assert.doesNotMatch(moduleSource, /innerHTML|outerHTML/i);
  assert.doesNotMatch(workerClientSource, /api\.github\.com|Authorization\s*:/i);
  assert.doesNotMatch(workerAuthSource, /localStorage|sessionStorage|document\.cookie|console\.|innerHTML|outerHTML/i);
  assert.match(workerAuthSource, /passwordInput\.value = ''/);
  assert.doesNotMatch(backtestDataSource, /api\.github\.com|Authorization\s*:/i);
  assert.doesNotMatch(backtestUiSource, /localStorage|sessionStorage|document\.cookie|console\./i);
  assert.doesNotMatch(backtestUiSource, /innerHTML|outerHTML/i);
  assert.doesNotMatch(html + moduleSource + backtestDataSource + backtestUiSource, /data-krx-token|data-backtest-token|backtestToken/);
  assert.match(html, /data-worker-password/);
  assert.doesNotMatch(html, /<img\b|<link\b[^>]*href=["']https?:|<script\b[^>]*src=["']https?:/i);
  assert.match(html, /value="data\/latest\.json"/);
  assert.match(html, /실제 기준일/);
});
