import { checkWorkerSession, loginToWorker, WorkerApiError } from './worker-client.js';

function messageFor(code) {
  const messages = {
    network: 'Worker 로그인 서버에 연결할 수 없습니다. 네트워크를 확인해 주세요.',
    unauthorized: '비밀번호를 확인해 주세요.',
    forbidden: '대시보드 출처가 허용되지 않았거나 요청이 거부되었습니다.',
    'upstream-unavailable': 'Worker가 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.',
    'invalid-password': '비밀번호를 입력해 주세요.',
    'invalid-response': 'Worker 응답을 확인할 수 없습니다.',
    aborted: '요청이 취소되었습니다.',
    http: 'Worker 로그인 요청을 처리하지 못했습니다.'
  };
  return messages[code] || 'Worker 로그인 상태를 확인할 수 없습니다.';
}

export function mountWorkerAuthPanel(root, options = {}) {
  if (!root) throw new TypeError('A Worker authentication panel root is required');
  const form = root.querySelector('[data-worker-auth-form]');
  const passwordInput = root.querySelector('[data-worker-password]');
  const status = root.querySelector('[data-worker-auth-status]');
  if (!form || !passwordInput || !status) throw new TypeError('Worker authentication controls are required');

  const checkSession = options.checkSession || checkWorkerSession;
  const login = options.login || loginToWorker;
  let requestGeneration = 0;
  let authenticated = false;

  const setStatus = (message, state = 'info') => {
    status.textContent = message;
    status.dataset.state = state;
  };
  const setAuthenticated = (value, message, state = 'info') => {
    authenticated = Boolean(value);
    root.dataset.workerAuthenticated = String(authenticated);
    const latestButton = root.querySelector('[data-krx-load]');
    if (latestButton) latestButton.disabled = !authenticated;
    const backtestButton = root.ownerDocument?.getElementById?.('runBtn') || globalThis.document?.getElementById?.('runBtn');
    if (backtestButton) backtestButton.disabled = !authenticated;
    setStatus(message, state);
    if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent('krx-worker-auth-change', { detail: { authenticated } }));
    }
  };

  const onSessionChange = (event) => {
    if (event?.detail?.authenticated === false && authenticated) {
      setAuthenticated(false, 'Worker 세션이 종료되었거나 만료되었습니다. 다시 로그인해 주세요.', 'error');
    }
  };
  globalThis.addEventListener?.('krx-worker-auth-change', onSessionChange);

  const onSubmit = async (event) => {
    event.preventDefault();
    const current = ++requestGeneration;
    let password = passwordInput.value;
    passwordInput.value = '';
    const submitButton = form.querySelector('button[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    setAuthenticated(false, 'Worker 로그인 확인 중…', 'loading');
    try {
      await login(password);
      if (current === requestGeneration) setAuthenticated(true, 'Worker 로그인 완료 · 15분 세션이 활성화되었습니다.', 'success');
    } catch (error) {
      if (current === requestGeneration) {
        const code = error instanceof WorkerApiError ? error.code : 'http';
        setAuthenticated(false, messageFor(code), 'error');
      }
    } finally {
      password = '';
      if (submitButton) submitButton.disabled = false;
    }
  };
  form.addEventListener('submit', onSubmit);

  const refreshSession = async () => {
    const current = ++requestGeneration;
    setStatus('Worker 로그인 상태 확인 중…', 'loading');
    try {
      const active = await checkSession();
      if (current !== requestGeneration) return;
      setAuthenticated(active, active
        ? 'Worker 로그인 상태 · 15분 세션이 활성화되었습니다.'
        : '비공개 데이터에 연결하려면 Worker 비밀번호로 로그인해 주세요.', active ? 'success' : 'info');
    } catch (error) {
      if (current !== requestGeneration) return;
      const code = error instanceof WorkerApiError ? error.code : 'http';
      setAuthenticated(false, messageFor(code), 'error');
    }
  };
  refreshSession();

  return {
    get authenticated() { return authenticated; },
    refresh: refreshSession,
    destroy() {
      requestGeneration += 1;
      form.removeEventListener('submit', onSubmit);
      globalThis.removeEventListener?.('krx-worker-auth-change', onSessionChange);
      setAuthenticated(false, '인증 화면이 닫혔습니다.', 'info');
    }
  };
}
