(() => {
  'use strict';

  const TOKEN = window.__CODEX_TOKEN__ || new URLSearchParams(location.search).get('token') || '';
  const CODEX_VERSION = window.__CODEX_VERSION__ || '0.178.0';
  const HOME_PATH = window.__CODEX_HOME__ || '';
  const PROJECTS_PATH = window.__CODEX_PROJECTS__ || '';

  const shimLog = [];
  window.__codexShimLog = shimLog;
  function record(kind, detail) {
    const entry = `[${new Date().toISOString().slice(11, 19)}] ${kind}: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 260)}`;
    shimLog.push(entry);
    if (shimLog.length > 200) shimLog.shift();
  }

  // ---- Mirror official preload.js document dataset bootstrap ----
  const storedTheme = localStorage.getItem('codex_mobile_theme') ||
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

  // ---- Dispatch host -> view message (matches preload.js codex_desktop:message-for-view) ----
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

  // ---- Local WebSocket connection to native codex app-server ----
  let ws = null;
  let wsOpen = false;
  const outQueue = [];
  const inflightHostIds = new Map();

  function sendJsonRpc(obj) {
    const line = JSON.stringify(obj);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(line);
    } else {
      outQueue.push(line);
    }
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
      wsOpen = true;
      record('ws', 'connected to native codex app-server');
      while (outQueue.length > 0) {
        ws.send(outQueue.shift());
      }
      setTimeout(broadcastConnected, 150);
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === 'bridge_status') {
        record('bridge_status', msg);
        if (msg.alive) broadcastConnected();
        return;
      }

      // JSON-RPC 2.0 response -> mcp-response
      if (msg.id !== undefined && !msg.method) {
        const hostId = inflightHostIds.get(msg.id) || 'local';
        inflightHostIds.delete(msg.id);
        emitToView({
          type: 'mcp-response',
          hostId,
          message: msg,
          receivedAtMs: Date.now(),
        });
        return;
      }

      // Server-initiated JSON-RPC request -> mcp-request
      if (msg.id !== undefined && msg.method) {
        emitToView({
          type: 'mcp-request',
          hostId: 'local',
          request: msg,
        });
        return;
      }

      // Server notification -> mcp-notification
      if (msg.method) {
        emitToView({
          type: 'mcp-notification',
          hostId: 'local',
          method: msg.method,
          params: msg.params || {},
        });
      }
    };

    ws.onclose = () => {
      wsOpen = false;
      record('ws', 'disconnected, reconnecting...');
      setTimeout(connectBridgeWs, 1500);
    };
  }

  // ---- Persisted Atom & Global State Store (localStorage-backed) ----
  const ATOM_PREFIX = 'codex_atom_v1:';
  function getAtom(key) {
    try {
      const raw = localStorage.getItem(ATOM_PREFIX + key);
      return raw ? JSON.parse(raw) : undefined;
    } catch { return undefined; }
  }
  function setAtom(key, val) {
    try { localStorage.setItem(ATOM_PREFIX + key, JSON.stringify(val)); } catch {}
  }

  // ---- Proxy CORS-free fetch helper ----
  async function proxyHttpRequest(opts) {
    const resp = await fetch('/api/proxy-fetch?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Codex-Token': TOKEN },
      body: JSON.stringify({
        url: opts.url,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: typeof opts.body === 'string' ? opts.body : (opts.body ? JSON.stringify(opts.body) : undefined),
      }),
    });
    return await resp.json();
  }

  async function handleRendererFetch(msg) {
    const requestId = msg.requestId;
    try {
      const data = await proxyHttpRequest(msg);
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

  // ---- Cap'n Web AppHost RPC Server (unblocks official initializeApp / host_services) ----
  function createAppHostRpcTarget() {
    const Capn = window.__CodexCapnWeb;
    if (!Capn || !Capn.RpcTarget) return null;
    const { RpcTarget } = Capn;

    class TelemetryService extends RpcTarget {
      log() {}
      flush() {}
    }
    class StartupService extends RpcTarget {
      whenReady() { return null; }
      getInitialSidebarBootstrap() { return null; }
    }
    class ExecutionHostsService extends RpcTarget {
      getDefaultHost() {
        return { id: 'local', kind: 'local', display_name: 'Android' };
      }
      listHosts() {
        return [{ id: 'local', kind: 'local', display_name: 'Android' }];
      }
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
      async fetch(requestId, opts) {
        try {
          const data = await proxyHttpRequest(opts || {});
          const status = Number(data.status) || 200;
          const headers = new Headers(data.headers || {});
          const bodyStr = typeof data.body === 'string' ? data.body : '';
          if (status >= 200 && status < 400) {
            return {
              response: new Response(bodyStr, { status, headers }),
            };
          }
          return {
            error: data.error || ('HTTP ' + status),
            status,
            responseStatus: status,
            errorKind: 'http',
            requestIds: {},
          };
        } catch (e) {
          return {
            error: String(e),
            status: 0,
            errorKind: 'network',
            requestIds: {},
          };
        }
      }
      async cancel() {}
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
      setTitle() {}
      focus() {}
      minimize() {}
      maximize() {}
      close() {}
    }
    class DesktopApplicationService extends RpcTarget {
      openInMainWindow() {}
      showSettings() {}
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
    }
    class AppServerService extends RpcTarget {
      async respond(payload) {
        const resp = payload && (payload.response || payload);
        if (resp && resp.id !== undefined) {
          sendJsonRpc({ jsonrpc: '2.0', id: resp.id, result: resp.result, error: resp.error });
        }
      }
      async abandon() {}
    }
    class AppServerLifecycleService extends RpcTarget {
      getStatus() { return { state: wsOpen ? 'connected' : 'connecting' }; }
      async restart() {
        if (window.CodexAndroid && window.CodexAndroid.restartBackend) {
          window.CodexAndroid.restartBackend();
        }
      }
    }
    class WorkspaceFilesService extends RpcTarget {
      async listDirectory(req) {
        const dirPath = (req && (req.path || req.directoryPath || req.root)) || PROJECTS_PATH || HOME_PATH;
        try {
          const r = await fetch('/api/fs?token=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(dirPath));
          const j = await r.json();
          return { entries: (j.entries || []).map(e => ({ name: e.name, path: e.path, isDirectory: !!e.isDir })) };
        } catch {
          return { entries: [] };
        }
      }
      async createTemporaryFile() { return null; }
      async releaseTemporaryFile() {}
    }
    class ProjectlessThreadsService extends RpcTarget {
      readWorkspaceRoot() { return PROJECTS_PATH || HOME_PATH || '/'; }
      createPaths() { return { workspaceRoot: PROJECTS_PATH || HOME_PATH || '/' }; }
    }
    class GlobalStateService extends RpcTarget {
      get(key) { return getAtom('gs:' + key); }
      set(key, val) { setAtom('gs:' + key, val); }
      async updateAndPersist(key, updater) {
        const prev = getAtom('gs:' + key);
        const next = typeof updater === 'function' ? updater(prev) : updater;
        setAtom('gs:' + key, next);
        return next;
      }
    }
    class SettingsService extends RpcTarget {
      get() { return getAtom('settings') || {}; }
      set(val) { setAtom('settings', val || {}); }
      subscribe() { return null; }
    }
    class ApplicationStateService extends RpcTarget {
      get() { return {}; }
      subscribe() { return null; }
    }
    class RendererLifecycleService extends RpcTarget {
      markReady() {}
      markFirstContentVisible() {}
      onReady() {}
    }
    class WindowNavigationService extends RpcTarget {
      setHistorySwipeNavigationState() {}
    }
    class NotificationsService extends RpcTarget {
      show() {}
      hide() {}
    }
    class BrowserPreferencesService extends RpcTarget {
      isDefaultBrowser() { return false; }
    }
    class ProcessMemoryService extends RpcTarget {
      getMemoryInfo() { return null; }
    }

    class AppHost extends RpcTarget {
      get telemetry() { return new TelemetryService(); }
      subscribeStartupProgress() { return null; }
      online() {}
      get services() {
        return {
          desktopRpc: { family: 'public', apiVersion: 18, minimumApiVersion: 5 },
          windowAppServerEvents: 'all',
          startup: new StartupService(),
          executionHosts: new ExecutionHostsService(),
          appInfo: new AppInfoService(),
          httpFetch: new HttpFetchService(),
          desktopWindow: new DesktopWindowService(),
          desktopApplication: new DesktopApplicationService(),
          openIn: new OpenInService(),
          appServer: new AppServerService(),
          appServerLifecycle: new AppServerLifecycleService(),
          workspaceFiles: new WorkspaceFilesService(),
          projectlessThreads: new ProjectlessThreadsService(),
          globalState: new GlobalStateService(),
          settings: new SettingsService(),
          applicationState: new ApplicationStateService(),
          rendererLifecycle: new RendererLifecycleService(),
          windowNavigation: new WindowNavigationService(),
          notifications: new NotificationsService(),
          browserPreferences: new BrowserPreferencesService(),
          processMemory: new ProcessMemoryService(),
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
        if (req && req.id !== undefined) {
          inflightHostIds.set(req.id, 'local');
        }
        sendJsonRpc({ jsonrpc: '2.0', id: req.id, method: req.method, params: req.params || {} });
      }
      async notify(method, params) {
        sendJsonRpc({ jsonrpc: '2.0', method, params: params || {} });
      }
      getStatus() {
        return { state: wsOpen ? 'connected' : 'connecting', transport: 'stdio' };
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
        if (req && req.id !== undefined) {
          inflightHostIds.set(req.id, msg.hostId || 'local');
        }
        sendJsonRpc({
          jsonrpc: '2.0',
          id: req.id,
          method: req.method,
          params: req.params !== undefined ? req.params : {},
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
        if (wsOpen) broadcastConnected();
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
        record('rpc', 'connect-app-host attached (CapnWeb)');
      }
    } else if (t === 'codex_desktop:connect-app-server-manager') {
      const port = e.ports && e.ports[0];
      if (port && window.__CodexCapnWeb && window.__CodexCapnWeb.newMessagePortRpcSession) {
        const target = createAppServerManagerRpcTarget();
        window.__CodexCapnWeb.newMessagePortRpcSession(port, target);
        record('rpc', 'connect-app-server-manager attached (CapnWeb)');
      }
    } else if (t === 'codex_desktop:connect-app-data-worker') {
      record('rpc', 'connect-app-data-worker');
    }
  });

  // Start WebSocket bridge immediately
  connectBridgeWs();
})();
