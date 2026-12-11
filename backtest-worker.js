import { runBacktest, BacktestError } from './backtest-engine.js';
import { loadPrivateBacktestArchive, BacktestDataError } from './krx-backtest-data.js';
import { clearWorkerSessionToken, setWorkerSessionToken, WorkerApiError } from './worker-client.js';

self.addEventListener('message', async (event) => {
  if (event.data?.type !== 'run') return;
  try {
    setWorkerSessionToken(event.data.sessionToken);
    const config = event.data.config || {};
    const archive = await loadPrivateBacktestArchive({
      end: config.end || '2026-12-04',
      onProgress: (progress) => self.postMessage({ type: 'progress', ...progress })
    });
    const result = await runBacktest({
      rows: archive.rows,
      benchmarkRows: archive.benchmarkRows,
      manifest: archive.manifest,
      config,
      onProgress: (progress) => self.postMessage({ type: 'progress', ...progress })
    });
    self.postMessage({ type: 'result', result });
  } catch (error) {
    const code = error instanceof BacktestDataError || error instanceof BacktestError || error instanceof WorkerApiError
      ? error.code
      : 'worker-error';
    self.postMessage({ type: 'error', code });
  } finally {
    clearWorkerSessionToken();
    self.close();
  }
});
