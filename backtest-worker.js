import { runBacktest, BacktestError } from './backtest-engine.js';
import { loadPrivateBacktestArchive, BacktestDataError } from './krx-backtest-data.js';

self.addEventListener('message', async (event) => {
  if (event.data?.type !== 'run') return;
  let token = String(event.data.token || '');
  try {
    const config = event.data.config || {};
    const archive = await loadPrivateBacktestArchive({
      token,
      end: config.end || '2026-12-04',
      onProgress: (progress) => self.postMessage({ type: 'progress', ...progress })
    });
    token = '';
    const result = await runBacktest({
      rows: archive.rows,
      benchmarkRows: archive.benchmarkRows,
      manifest: archive.manifest,
      config,
      onProgress: (progress) => self.postMessage({ type: 'progress', ...progress })
    });
    self.postMessage({ type: 'result', result });
  } catch (error) {
    const code = error instanceof BacktestDataError || error instanceof BacktestError
      ? error.code
      : 'worker-error';
    self.postMessage({ type: 'error', code });
  } finally {
    token = '';
    self.close();
  }
});
