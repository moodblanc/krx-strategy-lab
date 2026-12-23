import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessSignalFreshness,
  collectPaperRecommendations,
  mountDashboard,
  US_STRATEGIES
} from '../private-signals/app.js';
import { assessMarketDataFreshness, expectedLatestSessionDate } from '../private-signals/freshness.js';
import {
  addPaperTrade,
  emptyPaperState,
  PAPER_STORAGE_KEY,
  startPaperTrial
} from '../private-signals/paper-trading.js';

const FIXED_NOW = new Date('2026-12-23T13:46:29+09:00');
const isoDay = (date) => date.toISOString().slice(0, 10);
const plusDays = (date, days) => {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return isoDay(next);
};
const localDate = (market, now) => {
  const timeZone = market === 'US' ? 'America/New_York' : 'Asia/Seoul';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${value.year}-${value.month}-${value.day}`;
};

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.className = '';
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.type = '';
    this.attributes = {};
    this.listeners = new Map();
    this._textContent = '';
  }

  set textContent(value) {
    this._textContent = String(value ?? '');
    this.children = [];
  }

  get textContent() {
    return this._textContent + this.children.map((child) => child.textContent).join('');
  }

  appendChild(child) {
    if (child.nodeType === 11) {
      for (const node of [...child.children]) this.appendChild(node);
      child.children = [];
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...children) {
    this.children = [];
    this._textContent = '';
    for (const child of children) this.appendChild(child);
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || new Set();
    callbacks.add(callback);
    this.listeners.set(type, callbacks);
  }

  removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }

  async emit(type, event = {}) {
    const calls = [...(this.listeners.get(type) || [])].map((callback) => callback({
      preventDefault() {}, target: this, ...event
    }));
    await Promise.all(calls);
  }

  querySelectorAll(selector) {
    const className = selector.startsWith('.') ? selector.slice(1) : null;
    const matches = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (className && child.className.split(/\s+/).includes(className)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeDocument {
  constructor() {
    this.elements = new Map();
    this.listeners = new Map();
  }
  getElementById(id) { return this.elements.get(id) || null; }
  createElement(tagName) { return new FakeElement(tagName); }
  createDocumentFragment() {
    const fragment = new FakeElement('#fragment');
    fragment.nodeType = 11;
    return fragment;
  }

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || new Set();
    callbacks.add(callback);
    this.listeners.set(type, callbacks);
  }

  removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }

  dispatchEvent(event) {
    for (const callback of [...(this.listeners.get(event.type) || [])]) callback(event);
    return true;
  }
}

class FakeClock {
  constructor(instant) {
    this.now = new Date(instant).getTime();
    this.nextId = 1;
    this.timers = new Map();
  }

  setTimeout = (callback, delay = 0) => {
    const id = this.nextId++;
    this.timers.set(id, { callback, dueAt: this.now + Math.max(0, Number(delay) || 0) });
    return { id, unref() {} };
  };

  clearTimeout = (handle) => { this.timers.delete(typeof handle === 'object' ? handle.id : handle); };

  setNow(instant) { this.now = new Date(instant).getTime(); }

  advanceBy(milliseconds) {
    const target = this.now + milliseconds;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt || left[0] - right[0])[0];
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.now = timer.dueAt;
      timer.callback();
    }
    this.now = target;
  }

  get pendingTimerCount() { return this.timers.size; }
}

async function withFakeClock(instant, callback) {
  const RealDate = globalThis.Date;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const clock = new FakeClock(instant);
  class ClockDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  globalThis.Date = ClockDate;
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  try {
    return await callback(clock);
  } finally {
    globalThis.Date = RealDate;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

const REQUIRED_IDS = [
  'page-title', 'market-tab-us', 'market-tab-kr', 'market-panel-us', 'market-panel-kr',
  'login-form', 'username', 'password', 'login-button', 'refresh-button', 'signout-button',
  'status', 'auth-indicator', 'us-freshness', 'us-as-of', 'snapshot-meta', 'source-basis',
  'freshness-note', 'held-tickers', 'strategy-filters', 'clear-filters', 'overlap-count',
  'overlap-state', 'overlap-results', 'conditional-sell-state', 'conditional-sell-results',
  'kr-freshness', 'kr-as-of', 'kr-source-basis', 'kr-freshness-note', 'kr-signal-count',
  'kr-signal-state', 'kr-signal-results', 'kr-held-tickers', 'kr-conditional-sell-state',
  'kr-conditional-sell-results', 'paper-panel', 'paper-status-pill', 'paper-period', 'paper-state',
  'paper-performance', 'paper-start-button', 'paper-us-recommendations', 'paper-kr-recommendations',
  'paper-positions', 'paper-history', 'paper-trade-dialog', 'paper-dialog-title',
  'paper-dialog-context', 'paper-quantity', 'paper-price', 'paper-price-hint', 'paper-trade-cancel',
  'paper-trade-submit', 'paper-dialog-error', 'auth-panel', 'dashboard-content', 'session-controls'
];

function createDocument() {
  const document = new FakeDocument();
  for (const id of REQUIRED_IDS) {
    const tagName = id.endsWith('-form') ? 'form' : id.endsWith('-button') || id === 'refresh-button'
      || id === 'signout-button' || id === 'clear-filters' || id === 'market-tab-us' || id === 'market-tab-kr'
      ? 'button' : 'div';
    document.elements.set(id, new FakeElement(tagName, id));
  }
  for (const { key } of US_STRATEGIES) {
    document.elements.set(`filter-${key}`, new FakeElement('input', `filter-${key}`));
    document.elements.set(`count-${key}`, new FakeElement('span', `count-${key}`));
  }
  return document;
}

function syntheticSnapshots({ usDate, krDate } = {}) {
  const usAsOf = usDate || expectedLatestSessionDate('US', new Date());
  const krAsOf = krDate || expectedLatestSessionDate('KRX', new Date());
  const strategies = Object.fromEntries(US_STRATEGIES.map(({ key }) => [key, {
    state: 'available',
    rows: [{
      ticker: 'SYNTH', action: 'BUY', close: 125, date: usAsOf,
      reasons: ['synthetic shared candidate'], timing: 'synthetic entry window'
    }]
  }]));
  strategies['us-lowvol'].rows.push({
    ticker: 'HELDUS', action: 'SELL', close: 42, date: usAsOf,
    reasons: ['synthetic exit condition'], timing: 'synthetic US exit'
  });
  return {
    us: { schema_version: 1, as_of: usAsOf, source: { currency: 'USD', provider: 'synthetic test data' }, strategies },
    kr: {
      schema_version: 1, market: 'KRX', as_of: krAsOf, source: { provider: 'synthetic test data' },
      rows: [
        { ticker: '000001', market: 'KOSPI', action: 'BUY', date: krAsOf, close: 1000, reasons: ['synthetic entry'], timing: 'synthetic KR entry' },
        { ticker: '654321', market: 'KOSPI', action: 'HOLD', date: krAsOf, close: 1500, reasons: ['synthetic hold'], timing: 'synthetic KR hold' },
        { ticker: '123456', market: 'KOSDAQ', action: 'SELL', date: krAsOf, close: 2000, reasons: ['synthetic exit condition'], timing: 'synthetic KR exit' }
      ]
    }
  };
}

function makePaperStorage(usSignalDate, krSignalDate) {
  const now = new Date();
  let state = startPaperTrial(emptyPaperState(), now);
  state = addPaperTrade(state, {
    market: 'US', ticker: 'HELDUS', strategyKey: 'us-lowvol', side: 'BUY', quantity: 2,
    price: 40, signalDate: usSignalDate
  }, now);
  state = addPaperTrade(state, {
    market: 'KR', ticker: '123456', strategyKey: 'EMA_MOM', side: 'BUY', quantity: 3,
    price: 1800, signalDate: krSignalDate
  }, now);
  const values = new Map([[PAPER_STORAGE_KEY, JSON.stringify(state)]]);
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); }
  };
}

function makeClient(scenario) {
  const calls = { us: 0, kr: 0 };
  const client = {
    isAuthenticated: () => true,
    clear() {},
    async fetchLatest() {
      calls.us += 1;
      if (scenario.usError) throw new Error('synthetic US lookup failure');
      return scenario.snapshots.us;
    },
    async fetchKoreanLatest() {
      calls.kr += 1;
      if (scenario.krError) throw new Error('synthetic KR lookup failure');
      return scenario.snapshots.kr;
    }
  };
  return { client, calls };
}

const byId = (document, id) => document.getElementById(id);
const countClass = (element, className) => element.querySelectorAll(`.${className}`).length;

async function mountedScenario(options = {}) {
  const snapshots = syntheticSnapshots(options.dates);
  const document = createDocument();
  const { client, calls } = makeClient({ snapshots, ...options });
  const storage = makePaperStorage(snapshots.us.as_of, snapshots.kr.as_of);
  const dashboard = mountDashboard(document, client, storage);
  await dashboard.refresh();
  return { document, dashboard, calls, snapshots };
}

test('mountDashboard shows both markets only when both synthetic snapshots are fresh and suppresses sell signals otherwise', async (t) => {
  const cases = [
    { name: 'both fresh', options: {}, expectedFreshness: ['success', 'success'], visible: true },
    { name: 'US stale / Korea fresh', options: { dates: { usDate: '2000-01-03' } }, expectedFreshness: ['warning', 'success'], visible: false },
    { name: 'Korea stale / US fresh', options: { dates: { krDate: '2000-01-03' } }, expectedFreshness: ['success', 'warning'], visible: false },
    { name: 'US lookup fails / Korea fresh', options: { usError: true }, expectedFreshness: ['warning', 'success'], visible: false },
    { name: 'Korea lookup fails / US fresh', options: { krError: true }, expectedFreshness: ['success', 'warning'], visible: false },
    { name: 'both lookups fail', options: { usError: true, krError: true }, expectedFreshness: ['warning', 'warning'], visible: false }
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const { document, dashboard, calls } = await mountedScenario(scenario.options);
      try {
        assert.deepEqual([byId(document, 'us-freshness').dataset.state, byId(document, 'kr-freshness').dataset.state], scenario.expectedFreshness);
        assert.equal(calls.us, 1);
        assert.equal(calls.kr, 1);
        assert.equal(byId(document, 'overlap-results').hidden, !scenario.visible);
        assert.equal(byId(document, 'kr-signal-results').hidden, !scenario.visible);
        assert.equal(byId(document, 'conditional-sell-results').hidden, true, 'held tickers are empty until the owner enters them');
        assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true, 'held tickers are empty until the owner enters them');
        if (scenario.visible) {
          assert.match(byId(document, 'overlap-results').textContent, /SYNTH/);
          assert.match(byId(document, 'kr-signal-results').textContent, /000001/);
          assert.match(byId(document, 'paper-us-recommendations').textContent, /SYNTH/);
          assert.match(byId(document, 'paper-kr-recommendations').textContent, /000001/);
          assert.equal(byId(document, 'paper-us-recommendations').textContent.includes('HELDUS'), false);
          assert.equal(byId(document, 'paper-kr-recommendations').textContent.includes('123456'), false);
          assert.match(byId(document, 'paper-positions').textContent, /현재 전략 매도 조건: synthetic US exit/);
          assert.match(byId(document, 'paper-positions').textContent, /현재 전략 매도 조건: synthetic KR exit/);
        } else {
          if (!scenario.options.usError && !scenario.options.krError) {
            assert.equal(byId(document, 'overlap-count').textContent, '표시 안 함');
            assert.equal(byId(document, 'kr-signal-count').textContent, '표시 안 함');
          }
          assert.match(byId(document, 'paper-us-recommendations').textContent, /모두 최신일 때/);
          assert.match(byId(document, 'paper-kr-recommendations').textContent, /모두 최신일 때/);
          assert.equal(byId(document, 'paper-positions').textContent.includes('현재 전략 매도 조건:'), false);
          byId(document, 'filter-us-lowvol').checked = true;
          await byId(document, 'filter-us-lowvol').emit('change');
          byId(document, 'held-tickers').value = 'HELDUS';
          await byId(document, 'held-tickers').emit('input');
          byId(document, 'kr-held-tickers').value = '123456';
          await byId(document, 'kr-held-tickers').emit('input');
          assert.equal(byId(document, 'overlap-results').hidden, true);
          assert.equal(byId(document, 'kr-signal-results').hidden, true);
          assert.equal(byId(document, 'conditional-sell-results').hidden, true);
          assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true);
        }
      } finally {
        dashboard.destroy();
      }
    });
  }
});

test('refresh button, strategy filters, and held-ticker inputs re-render the real dashboard', async () => {
  const { document, dashboard, calls, snapshots } = await mountedScenario();
  try {
    const lowvol = byId(document, 'filter-us-lowvol');
    lowvol.checked = true;
    await lowvol.emit('change');
    assert.match(byId(document, 'overlap-results').textContent, /SYNTH/);
    assert.match(byId(document, 'overlap-state').textContent, /저변동성 모멘텀 후보만/);

    const usHeld = byId(document, 'held-tickers');
    usHeld.value = ' heldus ';
    await usHeld.emit('input');
    assert.equal(byId(document, 'conditional-sell-results').hidden, false);
    assert.match(byId(document, 'conditional-sell-results').textContent, /HELDUS/);
    assert.match(byId(document, 'conditional-sell-results').textContent, /매도/);

    const krHeld = byId(document, 'kr-held-tickers');
    krHeld.value = '123456';
    await krHeld.emit('input');
    assert.equal(byId(document, 'kr-conditional-sell-results').hidden, false);
    assert.match(byId(document, 'kr-conditional-sell-results').textContent, /123456/);
    assert.match(byId(document, 'kr-conditional-sell-results').textContent, /매도/);

    await byId(document, 'refresh-button').emit('click');
    assert.equal(calls.us, 2, 'the initial refresh and button-triggered refresh both call the client');
    assert.equal(calls.kr, 2);
    assert.equal(lowvol.checked, true, 'refresh preserves the chosen strategy filter');
    assert.match(byId(document, 'overlap-results').textContent, /SYNTH/);
    assert.equal(byId(document, 'conditional-sell-results').hidden, true, 'refresh clears user-entered holdings before rendering');
    assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true);
    assert.equal(byId(document, 'us-as-of').textContent, `스냅샷 기준일: ${snapshots.us.as_of}`);
  } finally {
    dashboard.destroy();
  }
});

test('collectPaperRecommendations requires both fresh markets and excludes every sell action', () => {
  const snapshots = syntheticSnapshots();
  const recommendations = collectPaperRecommendations(snapshots.us, true, snapshots.kr, true);
  assert.ok(recommendations.us.length > 0);
  assert.ok(recommendations.kr.length > 0);
  assert.ok(recommendations.us.every(({ action }) => ['BUY', 'TARGET'].includes(action)));
  assert.ok(recommendations.kr.every(({ action }) => action === 'BUY'));
  assert.equal(recommendations.us.some(({ ticker }) => ticker === 'HELDUS'), false);
  assert.equal(recommendations.kr.some(({ ticker }) => ticker === '123456'), false);
  assert.deepEqual(collectPaperRecommendations(snapshots.us, false, snapshots.kr, true), { us: [], kr: [] });
  assert.deepEqual(collectPaperRecommendations(snapshots.us, true, snapshots.kr, false), { us: [], kr: [] });
  assert.deepEqual(collectPaperRecommendations(null, true, snapshots.kr, true), { us: [], kr: [] });
});

test('assessSignalFreshness matches freshness.js session criteria and blocks missing or future dates', () => {
  const now = FIXED_NOW;
  const expectedUS = expectedLatestSessionDate('US', now);
  const expectedKR = expectedLatestSessionDate('KRX', now);
  const dates = [
    { us: expectedUS, kr: expectedKR },
    { us: '2000-01-03', kr: expectedKR },
    { us: expectedUS, kr: '2000-01-03' },
    { us: plusDays(localDate('US', now), 1), kr: expectedKR },
    { us: expectedUS, kr: plusDays(localDate('KR', now), 1) },
    { us: null, kr: undefined },
    { us: '', kr: '' }
  ];

  for (const { us, kr } of dates) {
    const result = assessSignalFreshness(us === null ? null : { as_of: us }, kr === undefined ? null : { as_of: kr }, now);
    const usReference = assessMarketDataFreshness(us, 'US', now);
    const krReference = assessMarketDataFreshness(kr, 'KRX', now);
    const usCurrent = Boolean(us) && usReference.current && us <= localDate('US', now);
    const krCurrent = Boolean(kr) && krReference.current && kr <= localDate('KR', now);
    assert.deepEqual(result.us, { current: usCurrent, expectedDate: usReference.expectedDate });
    assert.deepEqual(result.kr, { current: krCurrent, expectedDate: krReference.expectedDate });
    assert.equal(result.signalsVisible, usCurrent && krCurrent);
  }
});

test('real dashboard hides every signal on the US 16:30 boundary without fetching again and cannot be re-rendered back', async () => {
  await withFakeClock('2026-12-23T21:29:50.000Z', async (clock) => {
    const { document, dashboard, calls } = await mountedScenario({ dates: {
      usDate: '2026-12-22', krDate: '2026-12-22'
    } });
    try {
      assert.deepEqual([byId(document, 'us-freshness').dataset.state, byId(document, 'kr-freshness').dataset.state], ['success', 'success']);
      assert.equal(byId(document, 'overlap-results').hidden, false);
      assert.match(byId(document, 'overlap-results').textContent, /SYNTH/);
      assert.equal(byId(document, 'kr-signal-results').hidden, false);
      assert.match(byId(document, 'kr-signal-results').textContent, /654321/);
      assert.match(byId(document, 'paper-us-recommendations').textContent, /SYNTH/);
      assert.match(byId(document, 'paper-kr-recommendations').textContent, /000001/);

      byId(document, 'held-tickers').value = 'HELDUS';
      await byId(document, 'held-tickers').emit('input');
      byId(document, 'kr-held-tickers').value = '123456';
      await byId(document, 'kr-held-tickers').emit('input');
      assert.match(byId(document, 'conditional-sell-results').textContent, /HELDUS/);
      assert.match(byId(document, 'kr-conditional-sell-results').textContent, /123456/);
      assert.equal(clock.pendingTimerCount, 1, 'fresh loaded snapshots schedule a minute-boundary check');

      clock.advanceBy(10_010);

      assert.equal(byId(document, 'us-freshness').dataset.state, 'warning');
      assert.equal(byId(document, 'overlap-results').hidden, true);
      assert.equal(byId(document, 'kr-signal-results').hidden, true);
      assert.equal(byId(document, 'kr-signal-results').textContent.includes('654321'), false, 'HOLD signals are removed along with BUY signals');
      assert.equal(byId(document, 'conditional-sell-results').hidden, true);
      assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true);
      assert.match(byId(document, 'paper-us-recommendations').textContent, /모두 최신일 때/);
      assert.match(byId(document, 'paper-kr-recommendations').textContent, /모두 최신일 때/);
      assert.equal(byId(document, 'paper-positions').textContent.includes('현재 전략 매도 조건:'), false);
      assert.deepEqual(calls, { us: 1, kr: 1 }, 'freshness checks must not issue another snapshot fetch');

      byId(document, 'filter-us-lowvol').checked = true;
      await byId(document, 'filter-us-lowvol').emit('change');
      await byId(document, 'held-tickers').emit('input');
      await byId(document, 'kr-held-tickers').emit('input');
      assert.equal(byId(document, 'overlap-results').hidden, true, 'filter re-render cannot restore expired signals');
      assert.equal(byId(document, 'conditional-sell-results').hidden, true);
      assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true);
      assert.equal(byId(document, 'kr-signal-results').hidden, true);
    } finally {
      dashboard.destroy();
      assert.equal(clock.pendingTimerCount, 0, 'destroy clears any remaining freshness timeout');
    }
  });
});

test('real dashboard rechecks on visibilitychange at the Korea 08:00 boundary and destroy removes the listener and timer', async () => {
  await withFakeClock('2026-12-23T22:59:50.000Z', async (clock) => {
    const { document, dashboard, calls } = await mountedScenario({ dates: {
      usDate: '2026-12-23', krDate: '2026-12-22'
    } });
    try {
      assert.deepEqual([byId(document, 'us-freshness').dataset.state, byId(document, 'kr-freshness').dataset.state], ['success', 'success']);
      assert.equal(byId(document, 'kr-signal-results').hidden, false);
      assert.match(byId(document, 'kr-signal-results').textContent, /654321/);
      byId(document, 'held-tickers').value = 'HELDUS';
      await byId(document, 'held-tickers').emit('input');
      byId(document, 'kr-held-tickers').value = '123456';
      await byId(document, 'kr-held-tickers').emit('input');
      assert.equal(clock.pendingTimerCount, 1);
      assert.equal(document.listeners.get('visibilitychange')?.size, 1);

      clock.setNow('2026-12-23T23:00:00.010Z');
      document.dispatchEvent({ type: 'visibilitychange' });

      assert.equal(byId(document, 'kr-freshness').dataset.state, 'warning');
      assert.equal(byId(document, 'overlap-results').hidden, true);
      assert.equal(byId(document, 'kr-signal-results').hidden, true);
      assert.equal(byId(document, 'kr-signal-results').textContent.includes('654321'), false);
      assert.equal(byId(document, 'conditional-sell-results').hidden, true);
      assert.equal(byId(document, 'kr-conditional-sell-results').hidden, true);
      assert.match(byId(document, 'paper-us-recommendations').textContent, /모두 최신일 때/);
      assert.match(byId(document, 'paper-kr-recommendations').textContent, /모두 최신일 때/);
      assert.equal(byId(document, 'paper-positions').textContent.includes('현재 전략 매도 조건:'), false);
      assert.deepEqual(calls, { us: 1, kr: 1 }, 'visibilitychange recheck is local and does not fetch');
    } finally {
      dashboard.destroy();
      assert.equal(clock.pendingTimerCount, 0, 'destroy clears the minute-boundary timeout');
      assert.equal(document.listeners.get('visibilitychange')?.size || 0, 0, 'destroy unregisters visibilitychange');
    }
  });
});
