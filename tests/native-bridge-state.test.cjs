const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('only an initialized app-server is announced and disconnect invalidates pending RPC', async (t) => {
  const events = [];
  const sent = [];
  let socket;
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const context = vm.createContext({
    console: { error() {} }, URLSearchParams, Date, Symbol, performance, screen: {},
    location: { protocol: 'http:', host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234', search: '' },
    localStorage: { getItem() { return null; } }, document: { documentElement: { dataset: {} } },
    MutationObserver: class { observe() {} },
    MessageEvent: class { constructor(type, options) { this.data = options.data; } },
    WebSocket: class { static OPEN = 1; constructor() { socket = this; this.readyState = 1; } send(line) { sent.push(JSON.parse(line)); } },
    dispatchEvent(e) { events.push(e.data); }, addEventListener() {},
    setTimeout(callback, delay) { const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay); timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); clearTimeout(timer); },
  });
  vm.runInContext('window=globalThis', context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../android/app/src/main/assets/codex-patches/electron-shim.js'), 'utf8'), context);
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'bridge_status', alive: true, initialized: false }) });
  assert.equal(events.length, 0);
  socket.onmessage({ data: JSON.stringify({ type: 'bridge_status', alive: true, initialized: true }) });
  assert.deepEqual(events.map(e => e.type), ['codex-app-server-connection-changed', 'codex-app-server-initialized']);
  socket.onmessage({ data: JSON.stringify({ type: 'bridge_status', alive: false, initialized: false, reason: 'exit=1' }) });
  assert.equal(events.at(-1).state, 'disconnected');
  assert.equal(sent.length, 0);
});
