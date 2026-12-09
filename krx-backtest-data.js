const PRIVATE_REPOSITORY = 'moodblanc/krx-strategy-private-data';
const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MANIFEST_PATH = 'data/backtest/manifest.json';
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const HISTORY_FIELDS = ['date', 'ticker', 'market', 'open', 'high', 'low', 'close', 'turnover_krw', 'market_cap_krw'];
const BENCHMARK_FIELDS = ['date', 'market', 'close'];

export class BacktestDataError extends Error {
  constructor(code) {
    super(code);
    this.name = 'BacktestDataError';
    this.code = code;
  }
}

function safeError(code) {
  return new BacktestDataError(code);
}

function contentsUrl(path) {
  const parts = String(path || '').split('/');
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..')) {
    throw safeError('invalid-path');
  }
  return `${API_ROOT}/repos/${PRIVATE_REPOSITORY}/contents/${parts.map(encodeURIComponent).join('/')}`;
}

function decodeBase64Utf8(encoded) {
  try {
    const binary = atob(String(encoded || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw safeError('invalid-content');
  }
}

function decodeBase64Bytes(encoded) {
  try {
    const binary = atob(String(encoded || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  } catch {
    throw safeError('invalid-content');
  }
}

async function checkedFetch(url, token, accept, signal) {
  let response;
  try {
    response = await fetch(url, {
      method: 'GET', mode: 'cors', cache: 'no-store', redirect: 'error', credentials: 'omit', signal,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': API_VERSION
      }
    });
  } catch {
    throw safeError(signal?.aborted ? 'aborted' : 'network');
  }
  if (!response?.ok) {
    const status = Number(response?.status) || 0;
    if (status === 401) throw safeError('unauthorized');
    if (status === 403 || status === 429) throw safeError('forbidden-or-rate-limited');
    if (status === 404) throw safeError('not-found-or-no-access');
    throw safeError('http');
  }
  return response;
}

async function fetchManifest(token, signal) {
  const response = await checkedFetch(contentsUrl(MANIFEST_PATH), token, 'application/vnd.github+json', signal);
  let envelope;
  try {
    envelope = await response.json();
  } catch {
    throw safeError('invalid-content');
  }
  if (!envelope || envelope.type !== 'file' || envelope.encoding !== 'base64' || typeof envelope.content !== 'string') {
    throw safeError('invalid-content');
  }
  let manifest;
  try {
    manifest = JSON.parse(decodeBase64Utf8(envelope.content));
  } catch {
    throw safeError('invalid-content');
  }
  if (manifest.schema_version !== 1 || !manifest.history?.shards || !manifest.benchmark?.path
      || !manifest.history?.fields || manifest.history.fields.join(',') !== HISTORY_FIELDS.join(',')) {
    throw safeError('invalid-content');
  }
  return manifest;
}

async function readRawResponse(response) {
  let buffer;
  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.includes('json')) {
    let envelope;
    try { envelope = await response.json(); } catch { throw safeError('invalid-content'); }
    if (!envelope || envelope.type !== 'file' || envelope.encoding !== 'base64' || typeof envelope.content !== 'string') {
      throw safeError('invalid-content');
    }
    buffer = decodeBase64Bytes(envelope.content);
  } else {
    try { buffer = await response.arrayBuffer(); } catch { throw safeError('invalid-content'); }
  }
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0 || buffer.byteLength > MAX_FILE_BYTES) {
    throw safeError('invalid-content');
  }
  return buffer;
}

async function sha256Hex(buffer) {
  if (!globalThis.crypto?.subtle) throw safeError('unsupported-browser');
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    throw safeError('invalid-content');
  }
}

async function fetchVerifiedFile(path, token, expectedBytes, expectedHash, signal, accept = 'application/vnd.github.raw') {
  const response = await checkedFetch(contentsUrl(path), token, accept, signal);
  const buffer = await readRawResponse(response);
  if (Number.isFinite(expectedBytes) && buffer.byteLength !== expectedBytes) throw safeError('integrity');
  const digest = await sha256Hex(buffer);
  if (digest.toLowerCase() !== String(expectedHash || '').toLowerCase()) throw safeError('integrity');
  return buffer;
}

function parseCsvLine(line, expectedFields) {
  const fields = line.split(',');
  if (fields.length !== expectedFields.length || fields.some((field) => field.includes('"'))) {
    throw safeError('invalid-content');
  }
  const row = {};
  for (let i = 0; i < expectedFields.length; i += 1) row[expectedFields[i]] = fields[i];
  return row;
}

function* parsePlainCsv(buffer, expectedFields) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.shift() !== expectedFields.join(',')) throw safeError('invalid-content');
  for (const line of lines) {
    if (!line) continue;
    yield parseCsvLine(line, expectedFields);
  }
}

async function* parseGzipCsv(buffer, signal) {
  if (typeof DecompressionStream !== 'function' || typeof Blob === 'undefined') {
    throw safeError('unsupported-browser');
  }
  let reader;
  try {
    const decompressed = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    reader = decompressed.getReader();
  } catch {
    throw safeError('invalid-content');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let headerSeen = false;
  try {
    while (true) {
      if (signal?.aborted) throw safeError('aborted');
      const { value, done } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (!line) continue;
        if (!headerSeen) {
          if (line !== HISTORY_FIELDS.join(',')) throw safeError('invalid-content');
          headerSeen = true;
        } else {
          yield parseCsvLine(line, HISTORY_FIELDS);
        }
      }
      if (done) break;
    }
    if (pending) {
      const line = pending.replace(/\r$/, '');
      if (!headerSeen) {
        if (line !== HISTORY_FIELDS.join(',')) throw safeError('invalid-content');
        headerSeen = true;
      } else {
        yield parseCsvLine(line, HISTORY_FIELDS);
      }
    }
    if (!headerSeen) throw safeError('invalid-content');
  } catch (error) {
    if (error instanceof BacktestDataError) throw error;
    throw safeError('invalid-content');
  } finally {
    try { reader.releaseLock(); } catch { /* no-op */ }
  }
}

function validateShardPath(year, shard) {
  return typeof shard?.path === 'string'
    && shard.path === `history/${year}.csv.gz`
    && Number.isInteger(shard.rows) && shard.rows > 0
    && Number.isInteger(shard.bytes) && shard.bytes > 0
    && /^[a-f0-9]{64}$/i.test(shard.sha256 || '');
}

export async function loadPrivateBacktestArchive({ token, end = '2026-12-04', signal, onProgress = () => {} } = {}) {
  if (typeof token !== 'string' || !token.trim()) throw safeError('missing-token');
  const credential = token.trim();
  const manifest = await fetchManifest(credential, signal);
  if (end < manifest.history.first_date || end > manifest.history.last_date) throw safeError('outside-verified-range');

  const benchmarkBuffer = await fetchVerifiedFile(
    `data/backtest/${manifest.benchmark.path}`,
    credential,
    manifest.benchmark.bytes,
    manifest.benchmark.sha256,
    signal,
    'application/vnd.github.raw'
  );
  const benchmarkRows = [...parsePlainCsv(benchmarkBuffer, BENCHMARK_FIELDS)];
  if (benchmarkRows.length !== manifest.benchmark.rows) throw safeError('integrity');
  onProgress({ phase: 'benchmark-ready', rows: benchmarkRows.length });

  const endYear = Number(end.slice(0, 4));
  const years = Object.keys(manifest.history.shards).sort().filter((year) => Number(year) <= endYear);
  if (!years.length) throw safeError('invalid-content');
  for (const year of years) {
    if (!/^\d{4}$/.test(year) || !validateShardPath(year, manifest.history.shards[year])) throw safeError('invalid-content');
  }

  const rows = (async function* streamHistory() {
    let totalRows = 0;
    for (let index = 0; index < years.length; index += 1) {
      const year = years[index];
      const shard = manifest.history.shards[year];
      onProgress({ phase: 'history-download', year, current: index + 1, total: years.length });
      const buffer = await fetchVerifiedFile(
        `data/backtest/${shard.path}`, credential, shard.bytes, shard.sha256, signal
      );
      let count = 0;
      for await (const row of parseGzipCsv(buffer, signal)) {
        if (row.date.slice(0, 4) !== year) throw safeError('invalid-content');
        count += 1;
        totalRows += 1;
        yield row;
      }
      if (count !== shard.rows) throw safeError('integrity');
      onProgress({ phase: 'history-ready', year, rows: count, current: index + 1, total: years.length });
    }
    const expectedRows = years.reduce((sum, year) => sum + manifest.history.shards[year].rows, 0);
    if (totalRows !== expectedRows) throw safeError('integrity');
  })();

  return { manifest, benchmarkRows, rows };
}

export const backtestDataConfig = Object.freeze({
  repository: PRIVATE_REPOSITORY,
  manifestPath: MANIFEST_PATH,
  apiRoot: API_ROOT,
  historyFields: HISTORY_FIELDS.slice()
});
