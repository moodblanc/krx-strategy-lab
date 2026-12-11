import test from 'node:test';
import assert from 'node:assert/strict';
import { mountWorkerAuthPanel } from '../worker-auth.js';

class FakeElement {
  constructor() {
    this.dataset = {};
    this.value = '';
    this.disabled = false;
    this.textContent = '';
    this.listeners = new Map();
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name) { this.listeners.delete(name); }
  querySelector(selector) { return this.lookup?.get(selector) || null; }
}

test('Worker auth panel clears the password before login and enables both protected actions on success', async () => {
  const root = new FakeElement();
  const form = new FakeElement();
  const passwordInput = new FakeElement();
  const status = new FakeElement();
  const submitButton = new FakeElement();
  const latestButton = new FakeElement();
  const runButton = new FakeElement();
  const documentRef = { getElementById: (id) => id === 'runBtn' ? runButton : null };
  root.ownerDocument = documentRef;
  root.lookup = new Map([
    ['[data-worker-auth-form]', form],
    ['[data-worker-password]', passwordInput],
    ['[data-worker-auth-status]', status],
    ['[data-krx-load]', latestButton]
  ]);
  form.lookup = new Map([['button[type="submit"]', submitButton]]);
  passwordInput.value = 'dashboard-password-for-test';
  let submittedPassword;

  const mounted = mountWorkerAuthPanel(root, {
    async checkSession() { return false; },
    async login(password) {
      assert.equal(passwordInput.value, '');
      submittedPassword = password;
    }
  });

  await form.listeners.get('submit')({ preventDefault() {} });
  assert.equal(submittedPassword, 'dashboard-password-for-test');
  assert.equal(passwordInput.value, '');
  assert.equal(root.dataset.workerAuthenticated, 'true');
  assert.equal(latestButton.disabled, false);
  assert.equal(runButton.disabled, false);
  assert.match(status.textContent, /로그인 완료/);
  mounted.destroy();
});
