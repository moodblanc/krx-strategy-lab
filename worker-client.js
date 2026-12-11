export const WORKER_ORIGIN = 'https://krx-worker-password-prototype.dydgml5522.workers.dev';
const WORKER_API_ROOT = `${WORKER_ORIGIN}/api`;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SESSION_TTL_MS = 15 * 60 * 1000;
let sessionToken = null;
let sessionExpiresAt = 0;
let expirationTimer = null;

export class WorkerApiError extends Error {
  constructor(code) {
    super(code);
    this.name = 'WorkerApiError';
    this.code = code;
  }
}

function safeError(code) {
  return new WorkerApiError(code);
}

function isValidSessionToken(token) {
  return typeof token === 'string' && token.length <= 2048 && SESSION_TOKEN_PATTERN.test(token);
}

export function setWorkerSessionToken(token) {
  if (!isValidSessionToken(token)) throw safeError('unauthorized');
  clearWorkerSessionToken();
  sessionToken = token;
  sessionExpiresAt = Date.now() + SESSION_TTL_MS;
  expirationTimer = globalThis.setTimeout(expireSessionToken, SESSION_TTL_MS);
}

export function getWorkerSessionToken() {
  if (sessionToken && Date.now() >= sessionExpiresAt) notifySessionExpired();
  return sessionToken;
}

export function clearWorkerSessionToken() {
  if (expirationTimer !== null) globalThis.clearTimeout(expirationTimer);
  expirationTimer = null;
  sessionToken = null;
  sessionExpiresAt = 0;
}

function notifySessionExpired() {
  clearWorkerSessionToken();
  if (typeof globalThis.dispatchEvent !== 'function' || typeof globalThis.CustomEvent !== 'function') return;
  globalThis.dispatchEvent(new CustomEvent('krx-worker-auth-change', { detail: { authenticated: false } }));
}

function expireSessionToken() {
  const remaining = sessionExpiresAt - Date.now();
  if (!sessionToken) { expirationTimer = null; return; }
  if (remaining > 0) {
    expirationTimer = globalThis.setTimeout(expireSessionToken, remaining);
    return;
  }
  expirationTimer = null;
  notifySessionExpired();
}

globalThis.addEventListener?.('krx-worker-auth-change', (event) => {
  if (event?.detail?.authenticated === false) clearWorkerSessionToken();
});
globalThis.addEventListener?.('pagehide', notifySessionExpired);

async function postJson(endpoint, payload, { fetchImpl = globalThis.fetch, signal, accept = 'application/json', authenticate = true } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Fetch API is required');
  const headers = { 'Content-Type': 'application/json', Accept: accept };
  if (authenticate && sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  let response;
  try {
    response = await fetchImpl(`${WORKER_API_ROOT}${endpoint}`, {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      headers,
      body: JSON.stringify(payload),
      signal
    });
  } catch {
    throw safeError(signal?.aborted ? 'aborted' : 'network');
  }

  if (!response?.ok) {
    const status = Number(response?.status) || 0;
    if (status === 401) {
      notifySessionExpired();
      throw safeError('unauthorized');
    }
    if (status === 403) throw safeError('forbidden');
    if (status === 502 || status === 503) throw safeError('upstream-unavailable');
    throw safeError('http');
  }
  return response;
}

function validRepositoryPath(path) {
  if (typeof path !== 'string' || path.length > 180 || path.startsWith('/') || path.includes('\\') || /%2f|%5c/i.test(path)) {
    throw safeError('invalid-path');
  }
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || /[\u0000-\u001f]/.test(segment))) {
    throw safeError('invalid-path');
  }
  return path;
}

export function fetchWorkerFile(path, { signal, accept = 'application/vnd.github.raw', fetchImpl = globalThis.fetch } = {}) {
  const safePath = validRepositoryPath(path);
  return postJson('/krx/file', { path: safePath }, { fetchImpl, signal, accept });
}

export async function loginToWorker(password, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (typeof password !== 'string' || !password || new TextEncoder().encode(password).byteLength > 1024) {
    throw safeError('invalid-password');
  }
  clearWorkerSessionToken();
  const response = await postJson('/login', { password }, { fetchImpl, signal, authenticate: false });
  let payload;
  try { payload = await response.json(); } catch { throw safeError('invalid-response'); }
  if (payload?.authenticated !== true || !isValidSessionToken(payload?.token)) throw safeError('invalid-response');
  setWorkerSessionToken(payload.token);
  return true;
}

export async function checkWorkerSession({ fetchImpl = globalThis.fetch, signal } = {}) {
  if (!sessionToken) return false;
  try {
    const response = await postJson('/session', {}, { fetchImpl, signal });
    let payload;
    try { payload = await response.json(); } catch { throw safeError('invalid-response'); }
    const active = payload?.authenticated === true;
    if (!active) clearWorkerSessionToken();
    return active;
  } catch (error) {
    if (error instanceof WorkerApiError && error.code === 'unauthorized') return false;
    throw error;
  }
}
