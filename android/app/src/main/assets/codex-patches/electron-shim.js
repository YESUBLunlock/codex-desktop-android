(() => {
  'use strict';

  const TOKEN = window.__CODEX_TOKEN__ || new URLSearchParams(location.search).get('token') || '';
  const CODEX_VERSION = window.__CODEX_VERSION__ || '0.178.0';
  const HOME_PATH = window.__CODEX_HOME__ || '';
  const PROJECTS_PATH = window.__CODEX_PROJECTS__ || '';

  const shimLog = [];
  const lastErrors = [];
  let rendererReady = false;
  function reportRendererStatus(stage) {
    window.CodexAndroid?.reportRendererStatus?.(stage);
  }
  reportRendererStatus('shim');
  window.__codexShimLog = shimLog;
  function record(kind, detail) {
    const entry = `[${new Date().toISOString().slice(11, 19)}] ${kind}: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 260)}`;
    shimLog.push(entry);
    if (shimLog.length > 200) shimLog.shift();
  }
  function captureError(err) {
    const msg = err && (err.stack || err.message) ? String(err.stack || err.message) : String(err);
    lastErrors.push(msg.slice(0, 400));
    if (lastErrors.length > 8) lastErrors.shift();
    record('ERR', msg);
  }
  window.addEventListener('error', (e) => captureError(e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => captureError(e.reason));
  const origConsoleError = console.error;
  console.error = function (...args) {
    try {
      const joined = args.map((a) => (a && a.stack ? a.stack : (typeof a === 'object' ? JSON.stringify(a) : String(a)))).join(' ');
      if (joined && !joined.startsWith('Warning:')) captureError(joined);
    } catch {}
    return origConsoleError.apply(console, args);
  };

  // If official RootErrorBoundary ("ChatGPT hit a snag") ever appears, append the captured diagnostic under it (zero UI impact when healthy)
  const errObserver = new MutationObserver(() => {
    if (!lastErrors.length) return;
    const h = Array.from(document.querySelectorAll('h1,h2,h3,p')).find((el) =>
      el.textContent && el.textContent.includes('Something went wrong'));
    if (h && !document.getElementById('codex-err-diag')) {
      const pre = document.createElement('pre');
      pre.id = 'codex-err-diag';
      pre.style.cssText = 'margin:14px auto 0;max-width:92vw;padding:10px;border-radius:8px;background:rgba(127,127,127,.12);color:#888;font-size:11px;line-height:1.35;white-space:pre-wrap;word-break:break-word;text-align:left;max-height:32vh;overflow:auto;';
      pre.textContent = lastErrors.slice(-3).join('\n---\n');
      h.parentElement && h.parentElement.appendChild(pre);
    }
  });
  if (document.documentElement) {
    errObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  // ---- Mirror official preload.js document dataset bootstrap ----
  let themePreference;
  try { themePreference = localStorage.getItem('codex_mobile_theme'); } catch {}
  const storedTheme = themePreference ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  function applyDocAttrs(root) {
    if (!root) return;
    root.dataset.codexWindowType = 'electron';
    root.dataset.theme = storedTheme;
    root.dataset.startupContrast = 'system';
    root.dataset.contrast = 'normal';
    root.dataset.codexOs = 'linux';
    root.dataset.startupReducedMotion = 'no-preference';
    root.dataset.codexMobileNative = '1';
  }
  applyDocAttrs(document.documentElement);

  // ---- Dispatch host -> view message ----
  function emitToView(payload) {
    try {
      window.dispatchEvent(new MessageEvent('message', {
        data: payload,
        origin: window.location.origin,
        source: window,
      }));
    } catch (e) {
      record('emit_err', String(e));
    }
  }

  function navigateInMainWindow(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return;
    const destination = new URL(path, location.origin);
    if (destination.origin !== location.origin) return;
    emitToView({ type: 'navigate-to-route', path: destination.pathname + destination.search + destination.hash });
  }

  function showSettings(section) {
    const path = typeof section === 'string' && /^[a-z0-9-]+$/.test(section)
      ? `/settings/${section}` : '/settings';
    navigateInMainWindow(path);
  }

  // ---- Local WebSocket connection to native codex app-server ----
  let ws = null;
  let backendReady = false;
  let canQueueBeforeReady = true;
  let nextRpcId = 100000;
  const outQueue = [];
  const pendingRequests = new Map();
  const managerNotifListeners = new Set();
  const connectionListeners = new Set();
  const startedThreads = new Map();
  let connectionState = { state: 'connecting', appServerVersion: null, error: null,
    progress: null, sshAuthenticationRetryAt: null, transport: 'stdio' };

  function updateConnection(state, reason = null) {
    connectionState = { ...connectionState, state,
      appServerVersion: state === 'connected' ? CODEX_VERSION : connectionState.appServerVersion,
      error: reason === null ? null : { code: 'connection-failed', message: reason } };
    for (const listener of connectionListeners) listener(connectionState);
  }

  function settleRequest(id, response) {
    const pending = pendingRequests.get(id);
    if (!pending) return;
    pendingRequests.delete(id);
    clearTimeout(pending.timer);
    const index = outQueue.findIndex(req => req.id === id);
    if (index !== -1) outQueue.splice(index, 1);
    pending.complete(response);
  }

  function disconnectBackend(reason) {
    const wasReady = backendReady;
    backendReady = false;
    canQueueBeforeReady = false;
    startedThreads.clear();
    updateConnection('disconnected', reason);
    if (wasReady) {
      emitToView({ type: 'codex-app-server-connection-changed', hostId: 'local',
        state: 'disconnected', progress: null, error: reason || 'App-server disconnected',
        sshAuthenticationRetryAt: null, transport: 'stdio' });
    }
    outQueue.length = 0;
    for (const id of pendingRequests.keys()) {
      settleRequest(id, { error: { code: -32000, message: reason || 'App-server disconnected' } });
    }
  }

  function sendJsonRpc(obj, queueDuringStartup = false) {
    const line = JSON.stringify(obj);
    if (backendReady && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(line);
      return true;
    } else if (queueDuringStartup && canQueueBeforeReady) {
      outQueue.push(obj);
      return true;
    }
    return false;
  }

  // Cap'n Web and legacy renderer messages may reuse request IDs independently.
  // Give every outgoing request a transport ID and reply only to its caller.
  function forwardJsonRpc(method, params, complete) {
    const id = ++nextRpcId;
    const fail = (message) => settleRequest(id, { error: { code: -32000, message } });
    const timer = setTimeout(() => fail('App-server request timed out: ' + method), 30000);
    pendingRequests.set(id, { complete, timer });
    try {
      if (sendJsonRpc({ jsonrpc: '2.0', id, method, params: params ?? {} }, true)) return;
    } catch (error) {
      record('rpc_send_error', String(error));
    }
    fail('App-server unavailable: ' + method);
  }

  function requestJsonRpc(method, params) {
    return new Promise((resolve, reject) => {
      forwardJsonRpc(method, params, ({ error, result }) => {
        if (error) reject(Object.assign(new Error(error.message || 'RPC error'), error));
        else resolve(result);
      });
    });
  }

  function broadcastConnected() {
    emitToView({
      type: 'codex-app-server-connection-changed',
      hostId: 'local',
      state: 'connected',
      progress: null,
      error: null,
      sshAuthenticationRetryAt: null,
      transport: 'stdio',
    });
    emitToView({
      type: 'codex-app-server-initialized',
      hostId: 'local',
      appServerVersion: CODEX_VERSION,
      codexHome: HOME_PATH ? (HOME_PATH + '/.codex') : '',
      workspaceRoot: PROJECTS_PATH,
    });
  }

  function connectBridgeWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws?token=${encodeURIComponent(TOKEN)}`;
    ws = new WebSocket(url);

    ws.onopen = () => {
      record('ws', 'connected to native codex app-server');
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === 'bridge_status') {
        record('bridge_status', msg);
        if (msg.alive && msg.initialized) {
          if (!backendReady) {
            backendReady = true;
            canQueueBeforeReady = false;
            reportRendererStatus('backend');
            try {
              while (outQueue.length > 0) ws.send(JSON.stringify(outQueue.shift()));
            } catch {
              disconnectBackend('WebSocket could not send queued requests');
              ws.close();
              return;
            }
            updateConnection('connected');
            broadcastConnected();
          }
        } else if (!msg.alive || backendReady) {
          disconnectBackend(msg.reason || 'App-server unavailable');
        }
        return;
      }

      if (msg.id !== undefined && !msg.method) {
        settleRequest(msg.id, msg);
        return;
      }

      if (msg.id !== undefined && msg.method) {
        emitToView({
          type: 'mcp-request',
          hostId: 'local',
          request: msg,
        });
        return;
      }

      if (msg.method) {
        const thread = startedThreads.get(msg.params?.threadId);
        if (thread && (msg.method === 'turn/started' || msg.method === 'turn/completed')) {
          thread.latestTurnId = msg.params?.turn?.id ?? thread.latestTurnId;
        }
        managerNotifListeners.forEach((entry) => {
          try {
            if (!entry.methods || entry.methods.includes(msg.method)) {
              entry.listener({ method: msg.method, params: msg.params || {} }, Date.now());
            }
          } catch {}
        });
        emitToView({
          type: 'mcp-notification',
          hostId: 'local',
          method: msg.method,
          params: msg.params || {},
        });
      }
    };

    ws.onclose = () => {
      disconnectBackend('WebSocket disconnected');
      record('ws', 'disconnected, reconnecting...');
      setTimeout(connectBridgeWs, 1500);
    };
  }

  // ---- Persisted Atom & Global State Store (localStorage-backed) ----
  const ATOM_PREFIX = 'codex_atom_v1:';
  const GS_PREFIX = 'codex_gs_v1:';

  function getAtom(key) {
    try {
      const raw = localStorage.getItem(ATOM_PREFIX + key);
      return raw ? JSON.parse(raw) : undefined;
    } catch { return undefined; }
  }
  function setAtom(key, val) {
    try {
      if (val === undefined) localStorage.removeItem(ATOM_PREFIX + key);
      else localStorage.setItem(ATOM_PREFIX + key, JSON.stringify(val));
    } catch {}
  }
  function getAllAtoms() {
    const out = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(ATOM_PREFIX)) {
          const shortKey = k.slice(ATOM_PREFIX.length);
          try { out[shortKey] = JSON.parse(localStorage.getItem(k)); } catch {}
        }
      }
    } catch {}
    return out;
  }
  function getGlobalState(key) {
    try {
      const raw = localStorage.getItem(GS_PREFIX + key);
      return raw ? JSON.parse(raw) : undefined;
    } catch { return undefined; }
  }
  function setGlobalState(key, val) {
    try {
      if (val === undefined) localStorage.removeItem(GS_PREFIX + key);
      else localStorage.setItem(GS_PREFIX + key, JSON.stringify(val));
    } catch {}
  }

  // ---- Proxy CORS-free fetch helper ----
  async function proxyHttpRequest(opts, signal) {
    const resp = await fetch('/api/proxy-fetch?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Codex-Token': TOKEN },
      signal,
      body: JSON.stringify({
        url: opts.url,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: typeof opts.body === 'string' ? opts.body : (opts.body ? JSON.stringify(opts.body) : undefined),
      }),
    });
    const result = await resp.json();
    return { ...result, status: result.status ?? resp.status };
  }

  async function handleRendererFetch(msg) {
    const requestId = msg.requestId;
    try {
      const data = await proxyHttpRequest(msg, AbortSignal.timeout(50000));
      if (data.ok || (data.status >= 200 && data.status < 400)) {
        emitToView({
          type: 'fetch-response',
          responseType: 'success',
          requestId,
          status: data.status,
          headers: data.headers || {},
          bodyJsonString: data.body || '',
          body: data.body || '',
        });
      } else {
        emitToView({
          type: 'fetch-response',
          responseType: 'error',
          requestId,
          status: data.status || 500,
          responseStatus: data.status || 500,
          error: data.error || ('HTTP ' + data.status),
        });
      }
    } catch (e) {
      emitToView({
        type: 'fetch-response',
        responseType: 'error',
        requestId,
        status: 0,
        error: String(e),
      });
    }
  }

  // ---- Cap'n Web AppHost RPC Server ----
  function createAppHostRpcTarget() {
    const Capn = window.__CodexCapnWeb;
    if (!Capn || !Capn.RpcTarget) return null;
    const { RpcTarget } = Capn;

    class DisposableHandle extends RpcTarget {
      constructor(onDispose) {
        super();
        this._onDispose = onDispose;
      }
      dispose() {
        const onDispose = this._onDispose;
        this._onDispose = null;
        onDispose?.();
      }
      [Symbol.dispose]() { this.dispose(); }
    }

    class TelemetryService extends RpcTarget {
      log() {}
      flush() {}
    }

    class ExecutionHostsService extends RpcTarget {
      getDefaultHost() {
        return { id: 'local', kind: 'local', display_name: 'Android' };
      }
      listHosts() {
        return [{ id: 'local', kind: 'local', display_name: 'Android' }];
      }
    }

    class ExecutionPathsService extends RpcTarget {
      readHomeDirectory() { return HOME_PATH || '/'; }
      readCodexHome() { return HOME_PATH ? (HOME_PATH + '/.codex') : '/.codex'; }
    }

    class AppInfoService extends RpcTarget {
      get() {
        return {
          appVersion: CODEX_VERSION,
          buildNumber: '1',
          buildFlavor: 'prod',
          platform: 'linux',
          arch: 'arm64',
          isPackaged: true,
        };
      }
    }

    class HttpFetchService extends RpcTarget {
      #requests = new Map();
      async fetch(requestId, opts) {
        const controller = new AbortController();
        this.#requests.set(requestId, controller);
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50000)]);
          const data = await proxyHttpRequest(opts || {}, signal);
          const status = Number(data.status) || 0;
          const headers = new Headers(data.headers || {});
          const bodyStr = typeof data.body === 'string' ? data.body : '';
          if (status >= 200 && status < 400) {
            return {
              response: new Response([204, 205, 304].includes(status) ? null : bodyStr, { status, headers }),
            };
          }
          return {
            error: data.error || ('HTTP ' + status),
            status,
            responseStatus: status,
            errorKind: status === 0 ? 'network' : 'http',
            requestIds: {},
          };
        } catch (e) {
          return {
            error: String(e),
            status: 0,
            errorKind: 'network',
            requestIds: {},
          };
        } finally {
          if (this.#requests.get(requestId) === controller) this.#requests.delete(requestId);
        }
      }
      cancel(requestId) {
        this.#requests.get(requestId)?.abort();
      }
    }

    class DesktopWindowService extends RpcTarget {
      openLink(opts) {
        const url = opts && (opts.url || opts.href);
        if (url && window.CodexAndroid && window.CodexAndroid.openExternalUrl) {
          window.CodexAndroid.openExternalUrl(url);
        }
      }
      showDiff() {}
      openConfig() {}
      setMode() {}
      requestFocusState() { return { focused: true }; }
      setTitle() {}
      focus() {}
      minimize() {}
      maximize() {}
      close() {}
    }

    class DesktopApplicationService extends RpcTarget {
      openInMainWindow({ path } = {}) { navigateInMainWindow(path); }
      showSettings({ section } = {}) { showSettings(section); }
      setMenuBarEnabled() {}
      openBrowserInMainWindow(opts) {
        const url = opts && (opts.url || opts.href);
        if (url && window.CodexAndroid && window.CodexAndroid.openExternalUrl) {
          window.CodexAndroid.openExternalUrl(url);
        }
      }
    }

    class OpenInService extends RpcTarget {
      open(opts) {
        const url = typeof opts === 'string' ? opts : (opts && (opts.url || opts.target || opts.href));
        if (url && /^https?:\/\//i.test(url) && window.CodexAndroid && window.CodexAndroid.openExternalUrl) {
          window.CodexAndroid.openExternalUrl(url);
        }
      }
      setGlobalPreferredTarget() {}
    }

    class AppServerService extends RpcTarget {
      async request(payload) {
        const req = (payload && (payload.request || payload)) || {};
        return await requestJsonRpc(req.method, req.params);
      }
      async respond(payload) {
        const resp = payload && (payload.response || payload);
        if (resp && resp.id !== undefined) {
          sendJsonRpc({ jsonrpc: '2.0', id: resp.id, result: resp.result, error: resp.error });
        }
      }
      async abandon() {}
    }

    class AppServerLifecycleService extends RpcTarget {
      subscribeConnectionState(callback) {
        const listener = callback.dup();
        const notify = (snapshot) => Promise.resolve()
          .then(() => listener('local', snapshot)).catch(() => {});
        connectionListeners.add(notify);
        notify(connectionState);
        return new DisposableHandle(() => {
          connectionListeners.delete(notify);
          listener[Symbol.dispose]();
        });
      }
      restart() {
        if (!window.CodexAndroid?.restartBackend) throw new Error('Android backend restart unavailable');
        return new Promise((resolve, reject) => {
          let sameProcess = backendReady;
          const listener = ({ state }) => {
            if (state !== 'connected') {
              sameProcess = false;
            } else if (!sameProcess) {
              clearTimeout(timer);
              connectionListeners.delete(listener);
              resolve();
            }
          };
          const timer = setTimeout(() => {
            connectionListeners.delete(listener);
            reject(new Error('Codex backend did not restart in time'));
          }, 20000);
          connectionListeners.add(listener);
          try {
            window.CodexAndroid.restartBackend();
          } catch (error) {
            clearTimeout(timer);
            connectionListeners.delete(listener);
            reject(error);
          }
        });
      }
      getThreadPrewarmPolicy() { return 'disabled'; }
    }

    class WorkspaceFilesService extends RpcTarget {
      async listDirectory(req) {
        const workspaceRoot = req?.workspaceRoot || req?.root || PROJECTS_PATH || HOME_PATH;
        const directory = req?.path ?? req?.directoryPath ?? '';
        const dirPath = directory.startsWith('/') ? directory : workspaceRoot + '/' + directory;
        const r = await fetch('/api/fs/list?token=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(dirPath));
        if (!r.ok) throw new Error('Could not read directory (HTTP ' + r.status + ')');
        const j = await r.json();
        return {
          workspaceRoot,
          directoryPath: j.path,
          parentPath: j.parent,
          entries: j.items.map(e => ({
            name: e.name, path: e.path, type: e.type, isDirectory: !!e.isDir, isSymlink: !!e.isSymlink,
          })),
        };
      }
      async findExistingPaths(req) {
        const paths = (req && req.paths) || [];
        const checks = await Promise.all(paths.map(async (path) => {
          if (typeof path !== 'string' || !path.startsWith('/')) return null;
          try {
            await requestJsonRpc('fs/getMetadata', { path });
            return path;
          } catch (error) {
            if (error.code === -32603 && /\bos error (2|20)\b/.test(error.message)) return null;
            throw error;
          }
        }));
        return { existingPaths: checks.filter(path => path !== null) };
      }
    }

    class ProjectlessPathsRequest extends RpcTarget {
      #result;
      #disposed = false;

      constructor(root, splitDirectories) {
        super();
        this.root = root;
        this.splitDirectories = splitDirectories;
      }
      async #create() {
        const workspaceRoot = this.root.replace(/\/$/, '') + '/chat-' + crypto.randomUUID();
        const cwd = this.splitDirectories ? workspaceRoot + '/workspace' : workspaceRoot;
        const outputDirectory = this.splitDirectories ? workspaceRoot + '/outputs' : cwd;
        await requestJsonRpc('fs/createDirectory', { path: cwd, recursive: true });
        if (outputDirectory !== cwd) {
          await requestJsonRpc('fs/createDirectory', { path: outputDirectory, recursive: true });
        }
        return { workspaceRoot, cwd, outputDirectory };
      }
      wait() {
        if (this.#disposed) throw new DOMException('The workspace request was cancelled', 'AbortError');
        return this.#result ??= this.#create();
      }
      [Symbol.dispose]() { this.#disposed = true; }
    }

    class ProjectlessThreadsService extends RpcTarget {
      readWorkspaceRoot() { return PROJECTS_PATH || HOME_PATH || '/'; }
      createPaths(options = {}) {
        const root = PROJECTS_PATH || HOME_PATH;
        if (!root) throw new Error('Android workspace directory unavailable');
        return new ProjectlessPathsRequest(root, options.createSplitDirectories === true);
      }
    }

    // Matches Wbxh (read/write) + desktop atom persistence (subscribePersistedAtoms/updatePersistedAtom)
    const atomSubscribers = new Set();
    class ApplicationStateService extends RpcTarget {
      read(key) {
        return { value: getGlobalState(key) };
      }
      write(key, value) {
        setGlobalState(key, value);
        return { success: true };
      }
      subscribePersistedAtoms(callback) {
        if (typeof callback === 'function') {
          atomSubscribers.add(callback);
          Promise.resolve().then(() => {
            try {
              callback({
                state: getAllAtoms(),
                canWritePrimaryWindowTabPersistence: true,
              });
            } catch (e) {
              captureError(e);
            }
          });
        }
        return new DisposableHandle(() => {
          if (typeof callback === 'function') atomSubscribers.delete(callback);
        });
      }
      updatePersistedAtom(key, value, patch) {
        const next = patch !== undefined ? patch : value;
        setAtom(key, next);
        return { success: true };
      }
    }

    class RendererLifecycleService extends RpcTarget {
      ready() {
        if (rendererReady) return;
        rendererReady = true;
        reportRendererStatus('ready');
        if (backendReady) broadcastConnected();
      }
      markReady() { this.ready(); }
      markFirstContentVisible() { this.ready(); }
    }

    // The desktop renderer calls methods on the returned RPC capability, not
    // on the account/login/start JSON result. Keep that capability alive until
    // the app-server completes or cancels the matching login.
    let activeLogin = null;
    class ChatGptLoginSession extends RpcTarget {
      #loginId = null;
      #finished = false;
      #listener = null;
      #timer = null;
      #completion;
      #start;
      #resolve;
      #reject;
      #finishError;

      constructor(params) {
        super();
        this.#completion = new Promise((resolve, reject) => {
          this.#resolve = resolve;
          this.#reject = reject;
        });
        this.#completion.catch(() => {});
        if (activeLogin) {
          const error = new Error('A ChatGPT login is already in progress');
          this.#finish(error);
          this.#start = Promise.reject(error);
        } else {
          activeLogin = this;
          this.#start = this.#begin(params);
        }
        this.#start.catch(() => {});
      }
      async #begin(params) {
        const early = new Map();
        this.#listener = {
          methods: ['account/login/completed'],
          listener: ({ params: event }) => {
            if (typeof event.loginId !== 'string') return;
            if (this.#loginId === null) {
              early.set(event.loginId, event);
            } else if (event.loginId === this.#loginId) {
              this.#complete(event);
            }
          },
        };
        managerNotifListeners.add(this.#listener);
        try {
          const res = await requestJsonRpc('account/login/start', params);
          if (typeof res?.loginId === 'string' && res.loginId) this.#loginId = res.loginId;
          if (this.#finished) {
            await this.#cancelOnServer();
            throw this.#finishError;
          }
          if (res?.type !== params.type || !this.#loginId) {
            throw new Error('Unexpected response to account/login/start');
          }
          let details;
          if (params.type === 'chatgpt') {
            if (typeof res.authUrl !== 'string' || !res.authUrl) throw new Error('Missing sign-in URL');
            details = { authUrl: res.authUrl };
          } else {
            if (typeof res.verificationUrl !== 'string' || !res.verificationUrl ||
                typeof res.userCode !== 'string' || !res.userCode) {
              throw new Error('Missing device verification URL or code');
            }
            details = { verificationUrl: res.verificationUrl, userCode: res.userCode };
          }
          const event = early.get(this.#loginId);
          early.clear();
          if (event) this.#complete(event);
          else this.#timer = setTimeout(() => {
            this.#finish(new Error('Sign-in timed out. Start a new sign-in to try again.'));
            this.#cancelOnServer();
          }, 20 * 60 * 1000);
          return { loginId: this.#loginId, ...details };
        } catch (error) {
          if (!this.#finished) {
            this.#finish(error);
            this.#cancelOnServer();
          }
          throw error;
        } finally {
          if (this.#finished && activeLogin === this) activeLogin = null;
        }
      }
      #complete(event) {
        const { success, error, onboardingEntrypoint } = event;
        this.#finish(null, { success, error, ...(onboardingEntrypoint == null ? {} : { onboardingEntrypoint }) });
      }
      #finish(error, result, release = true) {
        this.#finished = true;
        this.#finishError = error;
        clearTimeout(this.#timer);
        if (this.#listener) managerNotifListeners.delete(this.#listener);
        if (release && activeLogin === this) activeLogin = null;
        if (error) this.#reject(error);
        else this.#resolve(result);
      }
      #cancelOnServer() {
        if (this.#loginId) {
          return requestJsonRpc('account/login/cancel', { loginId: this.#loginId }).catch(() => {});
        }
      }
      getStartResult() { return this.#start; }
      waitForCompletion() { return this.#completion; }
      cancel() {
        if (this.#finished) return;
        const error = new Error('Sign-in was cancelled');
        error.name = 'AbortError';
        this.#finish(error, undefined, false);
        if (this.#loginId) {
          return this.#cancelOnServer().finally(() => {
            if (activeLogin === this) activeLogin = null;
          });
        }
      }
      [Symbol.dispose]() { this.cancel(); }
    }

    function readAccount() {
      return requestJsonRpc('account/read', { refreshToken: false });
    }

    function readAuthStatus() {
      return requestJsonRpc('getAuthStatus', { includeToken: false, refreshToken: false });
    }

    class AccountInfoService extends RpcTarget {
      async readAccountInfo(refreshToken = false) {
        // The desktop renderer needs identity metadata, not the bearer token.
        // The app-server returns the user and workspace IDs in the same snapshot.
        const snapshot = refreshToken === true
          ? await requestJsonRpc('account/read', { refreshToken: true })
          : await readAccount();
        const status = await readAuthStatus();
        const authMethod = status.authMethod ?? null;
        const account = snapshot.account;
        const hasChatGptToken = account?.type === 'chatgpt'
          && (authMethod === 'chatgpt' || authMethod === 'chatgptAuthTokens');
        return {
          status: 'ready',
          data: {
            accountId: hasChatGptToken ? (snapshot.workspaceRouting?.chatgptAccountId ?? null) : null,
            userId: hasChatGptToken ? (snapshot.userId ?? null) : null,
            authenticatedUserId: hasChatGptToken ? (snapshot.userId ?? null) : null,
            email: hasChatGptToken ? (account.email ?? null) : null,
            plan: hasChatGptToken ? (account.planType ?? null) : null,
            authMethod,
            hasChatGptToken,
          },
        };
      }
    }

    class AccountClient extends RpcTarget {
      constructor(hostId) {
        super();
        this._hostId = hostId || 'local';
      }
      async getAccount() {
        return await readAccount();
      }
      async getAuthMethod() {
        return (await readAuthStatus()).authMethod ?? null;
      }
      async loginWithApiKey(apiKey) {
        const key = typeof apiKey === 'string' ? apiKey : (apiKey && apiKey.apiKey);
        return await requestJsonRpc('account/login/start', { type: 'apiKey', apiKey: key });
      }
      async logout() {
        await requestJsonRpc('account/logout', {});
      }
      createChatGptLoginSession(options = {}) {
        const params = { type: 'chatgpt' };
        if (options.useStreamlinedLogin === true) params.codexStreamlinedLogin = true;
        if (options.useHostedLoginSuccessPage === true) {
          params.useHostedLoginSuccessPage = true;
          if (options.appBrand === 'chatgpt') params.appBrand = 'chatgpt';
        }
        // The renderer opens the system browser after it receives authUrl.
        return new ChatGptLoginSession(params);
      }
      createChatGptDeviceCodeLoginSession() {
        return new ChatGptLoginSession({ type: 'chatgptDeviceCode' });
      }
      async createGatewayOAuthLoginSession() { return null; }
      subscribeAuthStatus(cb) {
        const listener = cb.dup();
        const notify = (status) => Promise.resolve().then(() => listener(status)).catch(() => {});
        let active = true;
        let revision = 0;
        const refresh = async () => {
          const ticket = ++revision;
          try {
            const status = await readAuthStatus();
            if (active && ticket === revision) {
              await notify({ authMethod: status.authMethod ?? null,
                requiresOpenaiAuth: status.requiresOpenaiAuth ?? true });
            }
          } catch {}
        };
        const entry = {
          methods: ['account/updated'],
          listener: ({ params }) => {
            ++revision;
            return notify({ authMethod: params.authMode ?? null });
          },
        };
        const onConnection = ({ state }) => {
          if (state === 'connected') void refresh();
          else ++revision;
        };
        managerNotifListeners.add(entry);
        connectionListeners.add(onConnection);
        onConnection(connectionState);
        return new DisposableHandle(() => {
          active = false;
          connectionListeners.delete(onConnection);
          managerNotifListeners.delete(entry);
          listener[Symbol.dispose]();
        });
      }
      async readConfigValues(params) {
        try {
          const r = await requestJsonRpc('config/read', params || {});
          return (r && r.config) || {};
        } catch { return {}; }
      }
      async sendRequest(method, params) {
        return await requestJsonRpc(method, params || {});
      }
    }

    class AppServerManagerClient extends RpcTarget {
      constructor(hostId) {
        super();
        this._hostId = hostId || 'local';
      }
      getHostId() { return this._hostId; }
      subscribe(opts) {
        if (opts && opts.type === 'notification' && typeof opts.listener === 'function') {
          const methods = typeof opts.methods === 'string' ? [opts.methods] : (Array.isArray(opts.methods) ? opts.methods : null);
          const listener = opts.listener.dup();
          const entry = { methods, listener: (...args) => Promise.resolve()
            .then(() => listener(...args)).catch(() => {}) };
          managerNotifListeners.add(entry);
          return new DisposableHandle(() => {
            managerNotifListeners.delete(entry);
            listener[Symbol.dispose]();
          });
        }
        return new DisposableHandle();
      }
      registerReplayAdmission() { return new DisposableHandle(); }
      subscribeOpeningTurnContext() { return new DisposableHandle(); }
      async getWorkInProgress() { return []; }
      getConversation() { return null; }
      getLoadedConversationHistory() { return null; }
      getConversationHistoryMetadata() { return null; }
      getConversationActionSettings() { return null; }
      getConversationEnvironments() { return []; }
      getTurn() { return null; }
      getTurnDiffContext() { return null; }
      getTurnEnvironmentContext() { return null; }
      getDynamicToolTurnContext() { return null; }
      getPlanForTab() { return null; }
      getNotificationContext() { return null; }
      getBackgroundTerminal() { return null; }
      getCommandExecutionItemKey() { return null; }
      getThreadImage() { return null; }
      getThreadImageSlideDeckCandidate() { return null; }
      listThreadGeneratedImages() { return []; }
      listTurnsTouchingFile() { return []; }
      async updateLegacyEnvironmentConnection() {}
      prewarmConversation() { return null; }
      getCachedConversationMetadata(id) { return startedThreads.get(id) ?? null; }
      async setThreadTitle(id, name, options = {}) {
        const thread = startedThreads.get(id);
        if (options.onlyIfUntitled && thread?.title) return;
        await requestJsonRpc('thread/name/set', { threadId: id, name });
        if (thread) thread.title = name;
      }
      async startConversation(params, options = {}) {
        if (this._hostId !== 'local') throw new Error('Only the local Android backend is available');
        const { requestOwner, assertRequestCurrent, afterConversationCreated, onSettled, onFirstTurnReady } = options;
        const checkCurrent = async () => {
          if (requestOwner) {
            const account = await readAccount();
            if (account.workspaceRouting?.chatgptAccountId !== requestOwner.accountId
                || account.userId !== requestOwner.userId) {
              throw new Error('The signed-in account changed before dispatch');
            }
          }
          await assertRequestCurrent?.();
        };
        const { cwd, input, collaborationMode, serviceTier, clientUserMessageId, turnTrigger } = params;
        if (typeof cwd !== 'string' || !cwd.startsWith('/') || !Array.isArray(input)) {
          throw new Error('A local workspace and message input are required');
        }
        if (params.attachments?.length || params.commentAttachments?.length || params.responseItems?.length
            || params.mcpAppModelContextAttachments?.length || params.sideConversation
            || (collaborationMode?.mode && collaborationMode.mode !== 'default')) {
          throw new Error('This Android bridge supports basic local conversations only');
        }
        const settings = collaborationMode?.settings;
        const model = settings?.model ?? params.model;
        const permission = params.useAppServerPermissionDefault ? null : params.permissionsConfig;
        const sandboxPolicy = permission?.sandboxPolicy;
        const sandbox = { readOnly: 'read-only', workspaceWrite: 'workspace-write',
          dangerFullAccess: 'danger-full-access' }[sandboxPolicy?.type];
        if (sandboxPolicy && typeof sandbox !== 'string') {
          throw new Error('This Android backend does not support the selected sandbox');
        }
        const approval = {
          approvalPolicy: permission?.approvalPolicy,
          approvalsReviewer: permission?.approvalsReviewer ?? params.approvalsReviewer,
        };
        let conversationId;
        let result;
        try {
          await checkCurrent();
          const { thread } = await requestJsonRpc('thread/start', {
            cwd, model, serviceTier, sandbox, ...approval,
          });
          conversationId = thread.id;
          startedThreads.set(conversationId, {
            title: thread.name ?? null, cwd: thread.cwd || cwd, modelProvider: thread.modelProvider ?? null,
            latestModel: thread.model ?? model ?? null, latestTurnId: null, historyAttached: false,
            ephemeral: thread.ephemeral === true, threadSource: thread.threadSource,
          });
          await afterConversationCreated?.(conversationId);
          if (input.length === 0) {
            result = { status: 'created', conversationId, firstTurn: { status: 'not-requested' } };
          } else {
            await checkCurrent();
            try {
              await onFirstTurnReady?.({ conversationId, cwd: thread.cwd || cwd, prewarm: null });
            } catch (error) {
              captureError(error);
            }
            const { turn } = await requestJsonRpc('turn/start', {
              threadId: conversationId, cwd: thread.cwd || cwd, input, clientUserMessageId, turnTrigger,
              model, effort: settings?.reasoning_effort, serviceTier, sandboxPolicy, ...approval,
            });
            const metadata = startedThreads.get(conversationId);
            if (metadata) metadata.latestTurnId = turn.id;
            result = { status: 'created', conversationId, firstTurn: { status: 'accepted', turnId: turn.id } };
          }
        } catch (error) {
          if (!conversationId) throw error;
          result = { status: 'created', conversationId, firstTurn: { status: 'not-started', message: error.message } };
        }
        try {
          await onSettled?.(result);
        } catch (error) {
          captureError(error);
        }
        return result;
      }
      async readConfigValues(params) {
        return (await requestJsonRpc('config/read', params ?? {})).config;
      }
      async request(req) {
        const r = req || {};
        return await requestJsonRpc(r.method, r.params);
      }
      async sendRequest(method, params) {
        return await requestJsonRpc(method, params || {});
      }
    }

    class AppServerManagersService extends RpcTarget {
      openAccount(hostId) {
        return new AccountClient(hostId);
      }
      open(hostId) {
        return {
          status: 'ready',
          supportsTranscriptToolUpdates: false,
          manager: new AppServerManagerClient(hostId),
        };
      }
      subscribe(hostId, cb) {
        if (typeof cb === 'function') {
          Promise.resolve().then(() => {
            try { cb(this.open(hostId)); } catch (e) { captureError(e); }
          });
        }
        return new DisposableHandle();
      }
    }

    class AppHost extends RpcTarget {
      get telemetry() { return new TelemetryService(); }
      subscribeStartupProgress() { return new DisposableHandle(); }
      online() {}
      get services() {
        return {
          desktopRpc: { family: 'public', apiVersion: 18, minimumApiVersion: 5 },
          windowAppServerEvents: 'all',
          // Android loads this page after native startup. Omit the optional
          // Electron startup capability so the webview mounts without its
          // separate startup overlay and moveBefore() dependency.
          executionHosts: new ExecutionHostsService(),
          executionPaths: new ExecutionPathsService(),
          appInfo: new AppInfoService(),
          httpFetch: new HttpFetchService(),
          desktopWindow: new DesktopWindowService(),
          desktopApplication: new DesktopApplicationService(),
          openIn: new OpenInService(),
          appServer: new AppServerService(),
          appServerLifecycle: new AppServerLifecycleService(),
          appServerManagers: new AppServerManagersService(),
          accountInfo: new AccountInfoService(),
          workspaceFiles: new WorkspaceFilesService(),
          projectlessThreads: new ProjectlessThreadsService(),
          applicationState: new ApplicationStateService(),
          rendererLifecycle: new RendererLifecycleService(),
          // The renderer probes optional auto-resolution methods after
          // opening a conversation. Android leaves approvals to the user.
          requestUserInputAutoResolution: {},
        };
      }
    }
    return new AppHost();
  }

  function createAppServerManagerRpcTarget() {
    const Capn = window.__CodexCapnWeb;
    if (!Capn || !Capn.RpcTarget) return null;
    const { RpcTarget } = Capn;
    class AppServerManager extends RpcTarget {
      async request(req) {
        return await requestJsonRpc(req.method, req.params);
      }
      async notify(method, params) {
        sendJsonRpc({ jsonrpc: '2.0', method, params: params || {} });
      }
      getStatus() {
        return { state: backendReady ? 'connected' : 'connecting', transport: 'stdio' };
      }
    }
    return new AppServerManager();
  }

  // ---- Main sendMessageFromView router ----
  async function sendMessageFromView(msg) {
    if (!msg || typeof msg !== 'object') return;
    const type = msg.type || '';
    record('view->host', type);

    switch (type) {
      case 'mcp-request': {
        const req = msg.request || msg.message || msg;
        if (req.id === undefined) {
          sendJsonRpc({ jsonrpc: '2.0', method: req.method, params: req.params ?? {} });
          return;
        }
        forwardJsonRpc(req.method, req.params, (response) => {
          emitToView({ type: 'mcp-response', hostId: msg.hostId || 'local',
            message: { ...response, jsonrpc: '2.0', id: req.id }, receivedAtMs: Date.now() });
        });
        return;
      }
      case 'mcp-response': {
        const resp = msg.response || msg.message || msg;
        sendJsonRpc({
          jsonrpc: '2.0',
          id: resp.id,
          result: resp.result,
          error: resp.error,
        });
        return;
      }
      case 'fetch': {
        handleRendererFetch(msg);
        return;
      }
      case 'ready':
      case 'view-focused':
      case 'renderer-ready': {
        if (backendReady) broadcastConnected();
        return;
      }
      case 'open-in-main-window': {
        navigateInMainWindow(msg.path);
        return;
      }
      case 'show-settings': {
        showSettings(msg.section);
        return;
      }
      case 'open-in-browser':
      case 'open-external':
      case 'open-url': {
        const url = msg.url || msg.href;
        if (url && window.CodexAndroid && window.CodexAndroid.openExternalUrl) {
          window.CodexAndroid.openExternalUrl(url);
        }
        return;
      }
      case 'persisted-atom-sync': {
        if (msg.key !== undefined) {
          if ('value' in msg) setAtom(msg.key, msg.value);
          emitToView({
            type: 'persisted-atom-sync',
            key: msg.key,
            value: getAtom(msg.key),
          });
        }
        return;
      }
      case 'persisted-atom-reset': {
        if (msg.key !== undefined) {
          try { localStorage.removeItem(ATOM_PREFIX + msg.key); } catch {}
        }
        return;
      }
      case 'copy-to-clipboard': {
        if (msg.text && window.CodexAndroid && window.CodexAndroid.copyToClipboard) {
          window.CodexAndroid.copyToClipboard(String(msg.text));
        }
        return;
      }
      case 'pick-folder':
      case 'select-workspace-folder': {
        if (window.CodexAndroid && window.CodexAndroid.pickFolder) {
          window.CodexAndroid.pickFolder();
        }
        return;
      }
      default:
        return;
    }
  }

  // ---- Expose official window globals ----
  window.codexWindowType = 'electron';
  window.electronBridge = {
    windowType: 'electron',
    usesStagingWidgetSandbox: false,
    acknowledgeChunkedMessage: () => {},
    preloadStartedAtMs: performance.timeOrigin,
    getTileMemoryBudgetCounts: () => null,
    sendMessageFromView,
    getPathForFile: () => null,
    startFileDrag: () => false,
    connectGitWorker: async () => null,
    initialDisplays: [{
      id: 1,
      bounds: { x: 0, y: 0, width: window.screen.width || 412, height: window.screen.height || 915 },
      workArea: { x: 0, y: 0, width: window.innerWidth || 412, height: window.innerHeight || 915 },
      scaleFactor: window.devicePixelRatio || 2,
    }],
    initialReducedMotionPreference: 'no-preference',
    initialOpaqueWindowSurfaceEnabled: true,
    sentryInitOptions: undefined,
    desktopUserAgent: `Codex Desktop/${CODEX_VERSION} (Linux; arm64)`,
    buildFlavor: 'prod',
    intelMacBuild: false,
  };

  // ---- Intercept Cap'n Web MessagePort handshakes from official renderer ----
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || typeof e.data !== 'object') return;
    const t = e.data.type;
    if (t === 'connect-app-host') {
      const port = e.data.port || (e.ports && e.ports[0]);
      if (port && window.__CodexCapnWeb && window.__CodexCapnWeb.newMessagePortRpcSession) {
        const target = createAppHostRpcTarget();
        window.__CodexCapnWeb.newMessagePortRpcSession(port, target);
        reportRendererStatus('rpc');
        record('rpc', 'connect-app-host attached (CapnWeb)');
      }
    } else if (t === 'codex_desktop:connect-app-server-manager') {
      const port = e.ports && e.ports[0];
      if (port && window.__CodexCapnWeb && window.__CodexCapnWeb.newMessagePortRpcSession) {
        const target = createAppServerManagerRpcTarget();
        window.__CodexCapnWeb.newMessagePortRpcSession(port, target);
        record('rpc', 'connect-app-server-manager attached (CapnWeb)');
      }
    }
  });

  connectBridgeWs();
})();
