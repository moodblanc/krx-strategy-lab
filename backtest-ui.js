import { getWorkerSessionToken } from './worker-client.js';

const VERIFIED_START = '2021-12-08';
const VERIFIED_END = '2026-12-04';
const $ = (id) => document.getElementById(id);
const runButton = $('runBtn');
const statusBadge = $('runStatus');
const title = $('resultTitle');
const body = $('resultText');
const progressText = $('backtestProgress');
const chartWrap = $('chartWrap');
const chart = $('equityChart');
const dataQuality = $('dataQuality');
let activeWorker = null;
let lastResult = null;
let sessionAuthenticated = false;

const ERROR_TEXT = {
  'invalid-period': '시작일과 종료일을 확인해 주세요. 최소 2거래일이 필요합니다.',
  'outside-verified-range': `검증된 기간은 ${VERIFIED_START}~${VERIFIED_END}입니다.`,
  'invalid-config': '자금·필터·보유 수 설정을 확인해 주세요.',
  'unsupported-strategy': '이 전략은 아직 실제 계산 엔진에 연결되지 않았습니다.',
  'invalid-data': '이력 또는 비교지수 데이터의 형식·정렬 검증에 실패했습니다.',
  integrity: '파일 크기·SHA-256·행 수 검증에 실패했습니다. 다시 시도해 주세요.',
  'unsupported-browser': '이 브라우저는 gzip 스트리밍 또는 SHA-256 검증을 지원하지 않습니다.',
  unauthorized: 'Worker 로그인 세션이 없거나 만료되었습니다. 페이지 상단에서 다시 로그인해 주세요.',
  forbidden: 'Worker가 대시보드 출처 또는 요청을 거부했습니다.',
  'upstream-unavailable': 'Worker가 비공개 과거 데이터를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.',
  network: 'Worker에 연결하지 못했습니다. 네트워크와 로그인 상태를 확인해 주세요.',
  aborted: '요청이 취소되었습니다.',
  'invalid-content': 'manifest 또는 데이터 파일 형식이 올바르지 않습니다.',
  'invalid-path': 'manifest의 데이터 경로가 올바르지 않습니다.',
  http: 'Worker가 데이터 요청을 처리하지 못했습니다.',
  'worker-error': '백테스트 Worker에서 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.'
};

function setStatus(label, isActive = false) {
  statusBadge.textContent = label;
  statusBadge.classList.toggle('green', !isActive && label === '완료');
}

function money(value) {
  if (!Number.isFinite(value)) return '—';
  return `${Math.round(value).toLocaleString('ko-KR')}원`;
}

function percent(value) {
  return Number.isFinite(value) ? `${value.toFixed(2)}%` : '—';
}

function setMetric(key, value) {
  const target = document.querySelector(`[data-metric="${key}"]`);
  if (target) target.textContent = String(value);
}

function clearMetrics() {
  lastResult = null;
  document.querySelectorAll('[data-metric]').forEach((node) => { node.textContent = '—'; });
  chartWrap.hidden = true;
  chart.replaceChildren();
  dataQuality.textContent = '데이터 범위와 한계는 계산 완료 후 여기에 표시됩니다. KOSPI 종합은 배당을 포함하지 않는 가격지수입니다.';
}

function setTags(values) {
  const root = $('resultTags');
  root.replaceChildren();
  for (const value of values) {
    const tag = document.createElement('span');
    tag.className = 'result-tag';
    tag.textContent = value;
    root.appendChild(tag);
  }
}

function svgElement(name, attributes = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function drawChart(result, showBenchmark) {
  const equity = result.chart?.equityKrw;
  const benchmarkIndex = result.chart?.benchmarkGrowthPct;
  const initial = result.chart?.initialCapitalKrw;
  if (!Array.isArray(equity) || equity.length < 2 || !Number.isFinite(initial)) return;

  const benchmark = Array.isArray(benchmarkIndex)
    ? benchmarkIndex.map((value) => Number(value) * initial / 100)
    : [];
  const usableBenchmark = showBenchmark && benchmark.length === equity.length
    ? benchmark.filter(Number.isFinite)
    : [];
  const all = [...equity.filter(Number.isFinite), ...usableBenchmark, initial];
  if (all.length < 2) return;
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (max === min) { max += 1; min -= 1; }

  const left = 58;
  const right = 782;
  const top = 20;
  const bottom = 236;
  const xAt = (index) => left + (right - left) * index / (equity.length - 1);
  const yAt = (value) => bottom - (value - min) / (max - min) * (bottom - top);

  chart.replaceChildren();
  for (let i = 0; i < 5; i += 1) {
    const y = top + (bottom - top) * i / 4;
    const value = max - (max - min) * i / 4;
    chart.appendChild(svgElement('line', { x1: left, y1: y, x2: right, y2: y, class: 'chart-grid' }));
    const label = svgElement('text', { x: left - 8, y: y + 3, 'text-anchor': 'end', class: 'chart-label' });
    label.textContent = `${(value / 1_000_000).toFixed(0)}백만`;
    chart.appendChild(label);
  }

  const addSeries = (values, color, width) => {
    const points = values.map((value, index) => Number.isFinite(value) ? `${xAt(index).toFixed(2)},${yAt(value).toFixed(2)}` : null).filter(Boolean).join(' ');
    chart.appendChild(svgElement('polyline', {
      points, fill: 'none', stroke: color, 'stroke-width': width,
      'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke'
    }));
  };
  addSeries(equity, '#56dfbd', 2.4);
  if (usableBenchmark.length === equity.length) addSeries(benchmark, '#f4c56e', 1.8);

  const dates = result.chart.dates || [];
  for (const [index, anchor] of [[0, 'start'], [dates.length - 1, 'end']]) {
    const label = svgElement('text', {
      x: index === 0 ? left : right, y: 260, 'text-anchor': anchor, class: 'chart-label'
    });
    label.textContent = dates[index] || '';
    chart.appendChild(label);
  }
  chartWrap.hidden = false;
  const benchmarkLegend = chartWrap.querySelector('.chart-legend span:last-child');
  if (benchmarkLegend) benchmarkLegend.hidden = !showBenchmark;
}

function renderResult(result, config) {
  lastResult = result;
  const summary = result.summary;
  setMetric('netReturnPct', percent(summary.netReturnPct));
  setMetric('cagrPct', percent(summary.cagrPct));
  setMetric('maxDrawdownPct', percent(summary.maxDrawdownPct));
  setMetric('winRatePct', summary.winRatePct == null ? '거래 없음' : percent(summary.winRatePct));
  setMetric('profitableStockCount', `${summary.profitableStockCount}종목`);
  setMetric('tradedStockCount', `${summary.tradedStockCount}종목`);
  setMetric('closedRoundTrips', `${summary.closedRoundTrips}건`);
  setMetric('totalCost', money(summary.costs?.total_cost_krw));
  setMetric('kospiPriceReturnPct', percent(summary.kospiPriceReturnPct));
  setMetric('endingCapital', money(summary.endingCapitalKrw));

  const strategyNames = {
    E: 'Strategy E',
    EMA_MOM: 'Strategy 1 · EMA50/200 + MOM50',
    MOM_12_1: '12-1 모멘텀',
    MOM_TOPN: '상대 모멘텀 Top-N',
    MOM_DUAL: '절대 + 상대 모멘텀',
    MOM_LOWVOL: '저변동성 모멘텀'
  };
  const strategyName = strategyNames[config.kind] || config.kind;
  title.textContent = `${strategyName} 계산 완료`;
  body.textContent = `${result.period.start}~${result.period.end} · ${result.period.sessions.toLocaleString('ko-KR')}거래일 · 전체 ${config.universe} 유니버스 · 최대 동시 보유 ${config.maxHoldings}종목. KOSPI 종합은 가격수익률 맥락 지표로 함께 계산했으며 초과수익 기준으로 사용하지 않았습니다.`;
  const capEok = Math.round(result.config.marketCapFloorKrw / 100_000_000);
  const turnoverLabel = config.turnoverMode === 'avg20' ? '20일 평균 거래대금' : '당일 거래대금';
  const momentumTags = config.kind === 'MOM_12_1'
    ? [`12-1 기준 ${config.momentumLookback}일·최근 제외 ${config.momentumSkip}일 · 모멘텀 > ${percent(100 * config.momentumFloor)}`, `리밸런싱 ${config.rebalance}`]
    : config.kind === 'MOM_TOPN'
      ? [`Top-${Math.min(config.topN, config.maxHoldings)} 적용 (요청 ${config.topN}, 전체 보유 한도 ${config.maxHoldings})`, `리밸런싱 ${config.rebalance} · ${config.weightMode === 'inverse-vol' ? `${config.volatilityLookback}일 변동성 역가중` : '동일가중'}`]
      : config.kind === 'MOM_DUAL'
        ? [`상대순위 ${config.momentumLookback}일·최근 제외 ${config.momentumSkip}일`, `절대수익률 > ${percent(100 * config.absoluteMomentumFloor)} · Top-${Math.min(config.topN, config.maxHoldings)} · ${config.rebalance}`]
      : config.kind === 'MOM_LOWVOL'
        ? [`모멘텀 ${config.momentumLookback}일 · 상위 후보 ${config.lowVolCandidateCount}`, `${config.volatilityLookback}일 변동성 낮은 상위 ${Math.min(config.lowVolHoldings, config.maxHoldings)} · ${config.rebalance}`]
      : [];
  setTags([
    `${result.period.start} — ${result.period.end}`,
    `${strategyName}`,
    `${config.universe}`,
    `시총 하한 ${capEok.toLocaleString('ko-KR')}억원`,
    `${turnoverLabel} ≥ ${Number(config.minTurnover / 100_000_000).toLocaleString('ko-KR')}억원`,
    `최대 보유 ${config.maxHoldings}종목`,
    ...momentumTags,
    '수수료 1.5bp · 슬리피지 10bp · 매도세 18bp',
    '실거래 주문 없음'
  ]);

  const quality = result.dataQuality;
  dataQuality.textContent = `이력 ${quality.archiveStart}~${quality.archiveEnd} · ${quality.rowCount.toLocaleString('ko-KR')}행 · 현재 상장 ${quality.currentListedTickers.toLocaleString('ko-KR')}종목 · 무효/사용불가 OHLC ${quality.invalidOrUnusableOhlcRows.toLocaleString('ko-KR')}행은 신호·체결에서 제외 · KOSPI/KOSDAQ 지수 ${quality.benchmarkRows.toLocaleString('ko-KR')}행 · manifest SHA-256 검증 완료. 현재 상장 종목 중심 데이터라 상장폐지 종목 누락에 따른 생존편향이 남고, 조정 OHLC 및 KOSPI 비교지수에는 현금배당이 포함되지 않습니다.`;
  drawChart(result, $('benchmark').checked);
}

function buildConfig() {
  const strategyId = document.querySelector('.strategy-option.selected')?.dataset.strategy || 'ema';
  const strategyKinds = {
    ema: 'EMA_MOM', strategyE: 'E', mom126: 'MOM_12_1',
    topn: 'MOM_TOPN', dual: 'MOM_DUAL', lowvol: 'MOM_LOWVOL'
  };
  if (!strategyKinds[strategyId]) {
    throw new Error('unsupported-strategy');
  }
  const start = $('dateStart').value;
  const end = $('dateEnd').value;
  const marketCapEok = Number($('marketCap').value);
  const turnoverEok = Number($('turnover').value);
  const initialCapitalManwon = Number($('capital').value);
  const maxHoldings = Number($('maxHoldings').value);
  const universe = $('universe').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)
      || start < VERIFIED_START || end > VERIFIED_END || start > end) {
    throw new Error('invalid-period');
  }
  if (![marketCapEok, turnoverEok, initialCapitalManwon, maxHoldings].every(Number.isFinite)
      || marketCapEok < 0 || turnoverEok < 0 || initialCapitalManwon <= 0
      || !Number.isInteger(maxHoldings) || maxHoldings < 1 || maxHoldings > 5) {
    throw new Error('invalid-config');
  }
  if (!['KRX 전체', 'KOSPI', 'KOSDAQ'].includes(universe)) throw new Error('invalid-config');
  const turnoverMode = $('turnoverMode').value === 'avg20' ? 'avg20' : 'daily';
  const config = {
    kind: strategyKinds[strategyId],
    start,
    end,
    universe,
    marketCapFloor: marketCapEok * 100_000_000,
    minTurnover: turnoverEok * 100_000_000,
    turnoverMode,
    maxHoldings,
    initialCapital: initialCapitalManwon * 10_000,
    commissionBps: 1.5,
    slippageBps: 10,
    sellTaxBps: 18
  };
  const rebalance = (id) => ({ '월간': 'monthly', '주간': 'weekly', '분기': 'quarterly' }[$(id)?.value] || 'monthly');
  const numberValue = (id) => Number($(id)?.value);
  if (strategyId === 'mom126') {
    Object.assign(config, {
      momentumLookback: numberValue('momLookback'), momentumSkip: numberValue('momSkip'),
      momentumFloor: numberValue('momFloor'), rebalance: rebalance('momRebalance')
    });
  } else if (strategyId === 'topn') {
    Object.assign(config, {
      momentumLookback: numberValue('topLookback'), momentumSkip: numberValue('topSkip'),
      topN: numberValue('topN'), rebalance: rebalance('topRebalance'),
      weightMode: $('topWeight')?.value === '변동성 역가중' ? 'inverse-vol' : 'equal',
      volatilityLookback: 60
    });
  } else if (strategyId === 'dual') {
    Object.assign(config, {
      momentumLookback: numberValue('dualLookback'), momentumSkip: 21,
      absoluteMomentumFloor: numberValue('dualFloor'), topN: numberValue('dualN'),
      rebalance: rebalance('dualRebalance')
    });
  } else if (strategyId === 'lowvol') {
    Object.assign(config, {
      momentumLookback: numberValue('lvLookback'), momentumSkip: 0,
      volatilityLookback: numberValue('lvVol'), lowVolCandidateCount: numberValue('lvTop'),
      lowVolHoldings: numberValue('lvHold'), rebalance: rebalance('lvRebalance')
    });
  }
  return config;
}

function showError(code) {
  const message = ERROR_TEXT[code] || ERROR_TEXT['worker-error'];
  title.textContent = '백테스트를 완료하지 못했습니다';
  body.textContent = message;
  progressText.textContent = '';
  setStatus('오류');
}

function startBacktest() {
  if (activeWorker) return;
  let config;
  try {
    config = buildConfig();
  } catch (error) {
    showError(error?.message === 'unsupported-strategy' ? 'unsupported-strategy' : error?.message);
    if (error?.message === 'unsupported-strategy') {
      body.textContent = '이 전략은 아직 실제 계산 엔진에 연결되지 않았습니다. EMA, Strategy E, 그리고 네 모멘텀 카드가 연결된 전략입니다.';
    }
    return;
  }

  const sessionToken = getWorkerSessionToken();
  if (!sessionAuthenticated || !sessionToken) {
    showError('unauthorized');
    runButton.disabled = true;
    return;
  }

  clearMetrics();
  title.textContent = '비공개 과거 데이터 로드 중';
  body.textContent = 'Worker에서 manifest·비교지수·연도별 압축 이력을 가져오고 크기와 SHA-256을 확인합니다. GitHub PAT는 브라우저에 전달되지 않으며, 15분 서명 세션 토큰만 백테스트 Worker 메모리에 임시 전달됩니다.';
  progressText.textContent = 'Worker 데이터 연결 중…';
  setStatus('실행 중', true);
  runButton.disabled = true;

  try {
    activeWorker = new Worker(new URL('./backtest-worker.js', import.meta.url), { type: 'module' });
  } catch {
    runButton.disabled = false;
    setStatus('오류');
    showError('unsupported-browser');
    return;
  }

  const worker = activeWorker;
  worker.addEventListener('message', (event) => {
    const message = event.data || {};
    if (message.type === 'progress') {
      if (message.phase === 'benchmark-ready') {
        progressText.textContent = `비교지수 ${Number(message.rows || 0).toLocaleString('ko-KR')}행 검증 완료. 과거 이력을 불러옵니다…`;
      } else if (message.phase === 'history-download') {
        progressText.textContent = `${message.year}년 압축 이력 다운로드 중 (${message.current}/${message.total})…`;
      } else if (message.phase === 'history-ready') {
        progressText.textContent = `${message.year}년 ${Number(message.rows || 0).toLocaleString('ko-KR')}행 무결성 확인 완료 (${message.current}/${message.total}).`;
      } else if (message.phase === 'calculating') {
        const current = Number(message.current || 0).toLocaleString('ko-KR');
        const total = Number(message.total || 0).toLocaleString('ko-KR');
        progressText.textContent = `전체 종목 신호·체결 계산 중: ${current}/${total} 거래일 · ${message.date || ''}`;
      } else if (message.phase === 'complete') {
        progressText.textContent = '계산 완료. 결과를 정리하고 있습니다…';
      }
      return;
    }
    if (message.type === 'result') {
      renderResult(message.result, config);
      progressText.textContent = '완료 · 거래비용과 데이터 품질 한계를 함께 표시했습니다.';
      setStatus('완료');
      worker.terminate();
      activeWorker = null;
      runButton.disabled = !sessionAuthenticated;
      return;
    }
    if (message.type === 'error') {
      if (message.code === 'unauthorized') {
        sessionAuthenticated = false;
        if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
          globalThis.dispatchEvent(new CustomEvent('krx-worker-auth-change', { detail: { authenticated: false } }));
        }
      }
      showError(message.code);
      worker.terminate();
      activeWorker = null;
      runButton.disabled = !sessionAuthenticated;
    }
  });
  worker.addEventListener('error', () => {
    showError('worker-error');
    worker.terminate();
    activeWorker = null;
    runButton.disabled = !sessionAuthenticated;
  });

  try {
    worker.postMessage({ type: 'run', config, sessionToken });
  } catch {
    showError('worker-error');
    worker.terminate();
    activeWorker = null;
    runButton.disabled = !sessionAuthenticated;
  }
}

sessionAuthenticated = document.querySelector('[data-krx-panel]')?.dataset?.workerAuthenticated === 'true';
runButton.disabled = !sessionAuthenticated;
globalThis.addEventListener?.('krx-worker-auth-change', (event) => {
  sessionAuthenticated = event?.detail?.authenticated === true;
  if (!activeWorker) runButton.disabled = !sessionAuthenticated;
});
runButton.addEventListener('click', startBacktest);
$('benchmark').addEventListener('change', () => {
  if (lastResult) drawChart(lastResult, $('benchmark').checked);
});
globalThis.addEventListener('pagehide', () => {
  if (activeWorker) activeWorker.terminate();
  activeWorker = null;
});
