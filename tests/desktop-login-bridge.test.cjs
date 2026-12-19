const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const vm = require('node:vm');
const { test } = require('node:test');

const assets = resolve(__dirname, '../android/app/src/main/assets/codex-patches');
function startBridge(t) {
  const callbacks = new Map();
  const timers = new Set();
  let socket;
  const requests = [];
  const events = [];
  const location = { protocol: 'http:', host: '127.0.0.1:8888', origin: 'http://127.0.0.1:8888', search: '' };
  class WebSocket {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = WebSocket.OPEN; }
    send(line) { requests.push(JSON.parse(line)); }
  }
  const ctx = vm.createContext({
    console: { error() {} }, location, URL, URLSearchParams, WebSocket, Symbol, Date,
    crypto, DOMException, __CODEX_PROJECTS__: '/app/projects',
    MessageEvent: class { constructor(type, init) { this.type = type; this.data = init.data; } },
    Headers, Request, Response, Blob, FormData, AbortController, TextEncoder, TextDecoder, ReadableStream, WritableStream,
    performance, screen: {}, document: { documentElement: { dataset: {} } },
    localStorage: { getItem() { return null; } },
    MutationObserver: class { observe() {} },
    addEventListener(type, cb) { callbacks.set(type, cb); },
    dispatchEvent(event) { events.push(event.data); },
    setTimeout(cb, ms) {
      const timer = setTimeout(() => { timers.delete(timer); cb(); }, ms);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); clearTimeout(timer); },
  });
  vm.runInContext('window = globalThis', ctx);
  for (const file of ['capnweb-host.js', 'electron-shim.js']) {
    vm.runInContext(readFileSync(resolve(assets, file), 'utf8'), ctx, { filename: file });
  }
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'bridge_status', alive: true, initialized: true }) });
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
    for (const timer of timers) clearTimeout(timer);
  });
  // Node delivers structured clones in the host realm; WebView delivers
  // them in the receiving JavaScript realm. Match that for JSON-only fixtures.
  const inRealm = vm.runInContext('json => ({ data: JSON.parse(json) })', ctx);
  function wrapPort(port) {
    return {
      start: () => port.start(),
      close: () => port.close(),
      postMessage: (value) => port.postMessage(value),
      addEventListener: (type, callback) => port.addEventListener(
        type, (event) => callback(type === 'message' ? inRealm(JSON.stringify(event.data)) : event)),
    };
  }
  ctx.port = wrapPort(port1);
  vm.runInContext('renderer = __CodexCapnWeb.newMessagePortRpcSession(port)', ctx);
  ctx.dispatchHandshake = callbacks.get('message');
  ctx.hostPort = wrapPort(port2);
  vm.runInContext('dispatchHandshake({source: window, data: {type: "connect-app-host", port: hostPort}})', ctx);
  vm.runInContext('account = renderer.services.appServerManagers.openAccount("local")', ctx);
  function login(method, options) {
    const stub = vm.runInContext(
      `account[${JSON.stringify(method)}](${JSON.stringify(options) ?? ''})`, ctx);
    function onStub(expression) {
      ctx.currentStub = stub;
      return vm.runInContext(`Promise.resolve(currentStub${expression})`, ctx);
    }
    return {
      getStartResult: () => onStub('.getStartResult()'),
      waitForCompletion: () => onStub('.waitForCompletion()'),
      cancel: () => onStub('.cancel()'),
      [Symbol.dispose]: () => onStub('[Symbol.dispose]()'),
    };
  }
  const account = {
    createChatGptLoginSession: (opts) => login('createChatGptLoginSession', opts),
    createChatGptDeviceCodeLoginSession: () => login('createChatGptDeviceCodeLoginSession'),
  };
  function deliver(msg) { socket.onmessage({ data: JSON.stringify(msg) }); }
  return {
    account, deliver, events,
    call(expression) { return vm.runInContext(`Promise.resolve(${expression})`, ctx); },
    async take(method) {
      for (let i = 0; i < 100; i++) {
        const index = requests.findIndex((req) => req.method === method);
        if (index !== -1) return requests.splice(index, 1)[0];
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.fail('Did not receive ' + method);
    },
  };
}

test('the desktop account-info service reads genuine account identity without requesting a token', async (t) => {
  const { call, take, deliver } = startBridge(t);
  const info = call('renderer.services.accountInfo.readAccountInfo()');
  const account = await take('account/read');
  deliver({ id: account.id, result: {
    account: { type: 'chatgpt', email: 'test@example.invalid', planType: 'plus' },
    userId: 'test-user', workspaceRouting: { chatgptAccountId: 'test-workspace' },
  } });
  const status = await take('getAuthStatus');
  assert.deepEqual(status.params, { includeToken: false, refreshToken: false });
  deliver({ id: status.id, result: { authMethod: 'chatgpt', requiresOpenaiAuth: true } });
  assert.deepEqual(JSON.parse(JSON.stringify(await info)), {
    status: 'ready',
    data: {
      accountId: 'test-workspace', userId: 'test-user', authenticatedUserId: 'test-user', email: 'test@example.invalid',
      plan: 'plus', authMethod: 'chatgpt', hasChatGptToken: true,
    },
  });
});

test('desktop RPC and legacy messages have independent request IDs and response paths', async (t) => {
  const { call, take, deliver, events } = startBridge(t);
  const desktop = call('renderer.services.appServer.request({id:7,method:"config/read"})');
  await call('electronBridge.sendMessageFromView({type:"mcp-request", request:{id:7,method:"thread/list"}})');
  const [config, threads] = await Promise.all([take('config/read'), take('thread/list')]);
  assert.notEqual(config.id, threads.id);
  deliver({ id: threads.id, result: { data: [] } });
  deliver({ id: config.id, result: { config: {} } });
  assert.deepEqual(JSON.parse(JSON.stringify(await desktop)), { config: {} });
  assert.deepEqual(events.filter(e => e.type === 'mcp-response').map(e => e.message.id), [7]);
});

test('a late renderer subscription receives the current app-server version and reconnects', async (t) => {
  const { call, deliver } = startBridge(t);
  await call('lifecycleSnapshots = []');
  await call('lifecycleSubscription = renderer.services.appServerLifecycle.subscribeConnectionState((host, state) => lifecycleSnapshots.push([host, state.state, state.appServerVersion]))');
  async function expectStates(expected) {
    for (let i = 0; i < 100; i++) {
      const states = JSON.parse(await call('JSON.stringify(lifecycleSnapshots)'));
      if (states.length >= expected.length) {
        assert.deepEqual(states, expected);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Did not receive the expected connection snapshots');
  }
  await expectStates([['local', 'connected', '0.178.0']]);
  deliver({ type: 'bridge_status', alive: false, initialized: false, reason: 'exit=1' });
  deliver({ type: 'bridge_status', alive: true, initialized: true });
  await expectStates([
    ['local', 'connected', '0.178.0'],
    ['local', 'disconnected', '0.178.0'],
    ['local', 'connected', '0.178.0'],
  ]);
});

test('a failed initial auth read is retried after the backend reconnects', async (t) => {
  const { call, take, deliver } = startBridge(t);
  await call('authSnapshots = []');
  await call('authSubscription = account.subscribeAuthStatus(status => authSnapshots.push(status))');
  const initial = await take('getAuthStatus');
  deliver({ id: initial.id, error: { code: -32000, message: 'App-server unavailable' } });
  deliver({ type: 'bridge_status', alive: false, initialized: false, reason: 'restart' });
  deliver({ type: 'bridge_status', alive: true, initialized: true });
  const retry = await take('getAuthStatus');
  assert.equal(retry.params.includeToken, false);
  deliver({ id: retry.id, result: { authMethod: 'chatgpt', requiresOpenaiAuth: true } });
  for (let i = 0; i < 100; i++) {
    const snapshots = JSON.parse(await call('JSON.stringify(authSnapshots)'));
    if (snapshots.length) {
      assert.deepEqual(snapshots, [{ authMethod: 'chatgpt', requiresOpenaiAuth: true }]);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Auth subscription did not recover after reconnect');
});

test('projectless workspace creation returns a waitable RPC and real split paths', async (t) => {
  const { call, take, deliver } = startBridge(t);
  const paths = call('renderer.services.projectlessThreads.createPaths({createSplitDirectories:true}).wait()');
  const workspace = await take('fs/createDirectory');
  assert.match(workspace.params.path, /^\/app\/projects\/chat-[0-9a-f-]+\/workspace$/);
  assert.equal(workspace.params.recursive, true);
  deliver({ id: workspace.id, result: {} });
  const outputs = await take('fs/createDirectory');
  const root = workspace.params.path.slice(0, -'/workspace'.length);
  assert.equal(outputs.params.path, root + '/outputs');
  deliver({ id: outputs.id, result: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(await paths)), {
    workspaceRoot: root, cwd: workspace.params.path, outputDirectory: outputs.params.path,
  });
});

test('opening message reaches the backend with the active workspace and permissions', async (t) => {
  const { call, take, deliver } = startBridge(t);
  const input = [{ type: 'text', text: 'local fixture', text_elements: [] }];
  const sandboxPolicy = { type: 'readOnly', networkAccess: false };
  const started = call(`renderer.services.appServerManagers.open("local").manager.startConversation(${JSON.stringify({
    cwd: '/app/projects/chat', input, permissionsConfig: { sandboxPolicy, approvalPolicy: 'on-request' },
    collaborationMode: { mode: 'default', settings: { model: 'fixture-model', reasoning_effort: 'low' } },
    clientUserMessageId: 'client-message', turnTrigger: 'composer',
  })})`);
  const thread = await take('thread/start');
  assert.deepEqual(thread.params, {
    cwd: '/app/projects/chat', model: 'fixture-model', sandbox: 'read-only', approvalPolicy: 'on-request',
  });
  deliver({ id: thread.id, result: { thread: { id: 'test-thread', cwd: '/app/projects/chat' } } });
  const turn = await take('turn/start');
  assert.deepEqual(turn.params, {
    threadId: 'test-thread', cwd: '/app/projects/chat', input, clientUserMessageId: 'client-message',
    turnTrigger: 'composer', model: 'fixture-model', effort: 'low', sandboxPolicy, approvalPolicy: 'on-request',
  });
  deliver({ id: turn.id, result: { turn: { id: 'test-turn' } } });
  assert.deepEqual(JSON.parse(JSON.stringify(await started)), {
    status: 'created', conversationId: 'test-thread', firstTurn: { status: 'accepted', turnId: 'test-turn' },
  });
});

test('an account read failure reaches the renderer without masquerading as logout', async (t) => {
  const { call, take, deliver } = startBridge(t);
  const account = call('account.getAccount()');
  const failure = assert.rejects(account, /temporarily unavailable/);
  const request = await take('account/read');
  deliver({ id: request.id, error: { code: -32000, message: 'Account temporarily unavailable' } });
  await failure;
});

test('desktop navigation actions emit router events for local pages', async (t) => {
  const { call, events } = startBridge(t);
  const navigationEvents = () => events.filter(event => event.type === 'navigate-to-route');
  await call('renderer.services.desktopApplication.showSettings({section:"personalization"})');
  await call('renderer.services.desktopApplication.openInMainWindow({path:"/local/test-thread"})');
  await call('renderer.services.desktopApplication.openInMainWindow({path:"//example.invalid/"})');
  await call('electronBridge.sendMessageFromView({type:"show-settings"})');
  assert.deepEqual(navigationEvents().map(event => event.path), [
    '/settings/personalization', '/local/test-thread', '/settings',
  ]);
});

test('browser sign-in exposes a pipelined RPC session and matches the completion ID', async (t) => {
  const { account, take, deliver } = startBridge(t);
  const session = account.createChatGptLoginSession({
    useStreamlinedLogin: true, useHostedLoginSuccessPage: true, appBrand: 'chatgpt',
  });
  const start = session.getStartResult();
  const req = await take('account/login/start');
  assert.deepEqual(req.params, {
    type: 'chatgpt', codexStreamlinedLogin: true, useHostedLoginSuccessPage: true, appBrand: 'chatgpt',
  });
  const authUrl = 'https://auth.openai.com/authorize';
  deliver({ id: req.id, result: { type: 'chatgpt', loginId: 'browser-login', authUrl } });
  assert.deepEqual({ ...await start }, { loginId: 'browser-login', authUrl });
  const completion = session.waitForCompletion();
  deliver({ method: 'account/login/completed', params: { loginId: 'unrelated', success: false } });
  deliver({ method: 'account/login/completed', params: { loginId: 'browser-login', success: true, error: null } });
  assert.deepEqual({ ...await completion }, { success: true, error: null });
  session[Symbol.dispose]();
});

test('device code preserves the exact verification fields, even with an early completion', async (t) => {
  const { account, take, deliver } = startBridge(t);
  const session = account.createChatGptDeviceCodeLoginSession();
  const start = session.getStartResult();
  const req = await take('account/login/start');
  assert.deepEqual(req.params, { type: 'chatgptDeviceCode' });
  const details = { loginId: 'device-login', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE' };
  deliver({ method: 'account/login/completed', params: { loginId: details.loginId, success: false, error: 'Expired' } });
  deliver({ id: req.id, result: { type: 'chatgptDeviceCode', ...details } });
  assert.deepEqual({ ...await start }, details);
  assert.deepEqual({ ...await session.waitForCompletion() }, { success: false, error: 'Expired' });
});

test('a cancellation before the start reply is forwarded once the login ID arrives', async (t) => {
  const { account, take, deliver } = startBridge(t);
  const session = account.createChatGptDeviceCodeLoginSession();
  const start = assert.rejects(session.getStartResult(), /cancelled/);
  const req = await take('account/login/start');
  await session.cancel();
  const second = account.createChatGptDeviceCodeLoginSession();
  await assert.rejects(second.getStartResult(), /already in progress/);
  deliver({ id: req.id, result: {
    type: 'chatgptDeviceCode', loginId: 'to-cancel',
    verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE',
  } });
  const cancel = await take('account/login/cancel');
  assert.deepEqual(cancel.params, { loginId: 'to-cancel' });
  deliver({ id: cancel.id, result: { status: 'canceled' } });
  await start;
});
