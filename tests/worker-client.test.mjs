import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKER_ORIGIN,
  WorkerApiError,
  checkWorkerSession,
  clearWorkerSessionToken,
  fetchWorkerFile,
  getWorkerSessionToken,
  loginToWorker,
  setWorkerSessionToken
} from '../worker-client.js';

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return body; }
});
const BASE_URL = `${WORKER_ORIGIN}/api`;
const SESSION_TOKEN = 'eyJhdWQiOiJrcngtcHJpdmF0ZS1yZWFkIn0.signature_value';

afterEach(() => clearWorkerSessionToken());

test('password login posts only to the Worker, omits cookies, and holds its signed token in module memory', async () => {
  let request;
  const result = await loginToWorker('test-password-never-stored', {
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { authenticated: true, token: SESSION_TOKEN });
    }
  });

  assert.equal(result, true);
  assert.equal(getWorkerSessionToken(), SESSION_TOKEN);
  assert.equal(request.url, `${BASE_URL}/login`);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.mode, 'cors');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.redirect, 'error');
  assert.deepEqual(JSON.parse(request.options.body), { password: 'test-password-never-stored' });
  assert.equal(request.options.headers.Authorization, undefined);
});

test('session check sends only the in-memory bearer and clears it on expiry', async () => {
  let request;
  setWorkerSessionToken(SESSION_TOKEN);
  const active = await checkWorkerSession({
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { authenticated: true });
    }
  });
  assert.equal(active, true);
  assert.equal(request.url, `${BASE_URL}/session`);
  assert.deepEqual(JSON.parse(request.options.body), {});
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.headers.Authorization, `Bearer ${SESSION_TOKEN}`);

  setWorkerSessionToken(SESSION_TOKEN);
  const expired = await checkWorkerSession({ fetchImpl: async () => jsonResponse(401, { error: 'unauthorized' }) });
  assert.equal(expired, false);
  assert.equal(getWorkerSessionToken(), null);
});

test('an idle in-memory bearer is automatically cleared at the 15-minute expiry', () => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let now = 1000;
  let timerCallback;
  let timerDelay;
  Date.now = () => now;
  globalThis.setTimeout = (callback, delay) => {
    timerCallback = callback;
    timerDelay = delay;
    return Symbol('fake timer');
  };
  globalThis.clearTimeout = () => {};
  try {
    setWorkerSessionToken(SESSION_TOKEN);
    assert.equal(getWorkerSessionToken(), SESSION_TOKEN);
    assert.equal(timerDelay, 15 * 60 * 1000);
    now += timerDelay;
    timerCallback();
    assert.equal(getWorkerSessionToken(), null);
  } finally {
    clearWorkerSessionToken();
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('a reload with no in-memory token performs no session request', async () => {
  let calls = 0;
  assert.equal(await checkWorkerSession({ fetchImpl: async () => { calls += 1; return jsonResponse(200, { authenticated: true }); } }), false);
  assert.equal(calls, 0);
});

test('private file reads use only the fixed Worker endpoint and send a session bearer, never the GitHub PAT', async () => {
  let request;
  setWorkerSessionToken(SESSION_TOKEN);
  const response = await fetchWorkerFile('data/backtest/manifest.json', {
    accept: 'application/vnd.github+json',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { type: 'file' });
    }
  });
  assert.equal(response.ok, true);
  assert.equal(request.url, `${BASE_URL}/krx/file`);
  assert.deepEqual(JSON.parse(request.options.body), { path: 'data/backtest/manifest.json' });
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.headers.Authorization, `Bearer ${SESSION_TOKEN}`);
  assert.equal(request.options.headers.Accept, 'application/vnd.github+json');
  assert.equal(JSON.stringify(request.options).includes('github-pat'), false);
});

test('rejects unsafe repository paths before fetch and sanitizes non-success responses', async () => {
  let calls = 0;
  assert.throws(() => fetchWorkerFile('../secret.json', {
    fetchImpl: async () => { calls += 1; return jsonResponse(200, {}); }
  }), (error) => error instanceof WorkerApiError && error.code === 'invalid-path');
  assert.equal(calls, 0);

  await assert.rejects(fetchWorkerFile('data/latest.json', {
    fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'sensitive payload'; } })
  }), (error) => {
    assert.ok(error instanceof WorkerApiError);
    assert.equal(error.code, 'unauthorized');
    assert.equal(error.message.includes('sensitive payload'), false);
    return true;
  });
  assert.equal(getWorkerSessionToken(), null);
});

test('rejects an invalid token response without retaining it', async () => {
  await assert.rejects(loginToWorker('test-password-never-stored', {
    fetchImpl: async () => jsonResponse(200, { authenticated: true, token: 'not-a-signed-token' })
  }), (error) => error instanceof WorkerApiError && error.code === 'invalid-response');
  assert.equal(getWorkerSessionToken(), null);
});
