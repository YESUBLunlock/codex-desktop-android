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

  // ---- Persisted Atom Store (localStorage-backed) ----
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

  // ---- Proxy CORS-free fetch requests from renderer ----
  async function handleRendererFetch(msg) {
    const requestId = msg.requestId;
    try {
      const resp = await fetch('/api/proxy-fetch?token=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Codex-Token': TOKEN },
        body: JSON.stringify({
          url: msg.url,
          method: msg.method || 'GET',
          headers: msg.headers || {},
          body: typeof msg.body === 'string' ? msg.body : (msg.body ? JSON.stringify(msg.body) : undefined),
        }),
      });
      const data = await resp.json();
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
      case 'persisted-atom-update': {
        if (msg.key !== undefined) setAtom(msg.key, msg.value);
        return;
      }
      case 'open-folder-dialog':
      case 'pick-folder':
      case 'select-workspace-folder': {
        if (window.CodexAndroid && window.CodexAndroid.pickFolder) {
          window.CodexAndroid.pickFolder();
        }
        return;
      }
      case 'copy-to-clipboard': {
        if (msg.text && window.CodexAndroid && window.CodexAndroid.copyToClipboard) {
          window.CodexAndroid.copyToClipboard(msg.text);
        }
        return;
      }
      default:
        // Non-blocking log for any desktop-only IPC message
        return;
    }
  }

  // ---- Expose window.codexWindowType & window.electronBridge (matches preload.js) ----
  const displayRect = {
    x: 0,
    y: 0,
    width: window.innerWidth || 390,
    height: window.innerHeight || 844,
  };

  window.codexWindowType = 'electron';
  window.electronBridge = {
    windowType: 'electron',
    usesStagingWidgetSandbox: false,
    acknowledgeChunkedMessage: (transferId, sequence) => {
      record('chunk-ack', `${transferId}#${sequence}`);
    },
    preloadStartedAtMs: Date.now(),
    getTileMemoryBudgetCounts: () => null,
    sendMessageFromView,
    getPathForFile: (file) => (file && file.path) || null,
    startFileDrag: () => false,
    connectGitWorker: async (arg) => {
      record('connectGitWorker', arg || {});
      return null;
    },
    initialDisplays: [{
      id: 1,
      bounds: displayRect,
      workArea: displayRect,
      scaleFactor: window.devicePixelRatio || 2,
    }],
    initialReducedMotionPreference: 'no-preference',
    initialOpaqueWindowSurfaceEnabled: true,
    sentryInitOptions: null,
    desktopUserAgent: `Codex Desktop/26.1215.22330 (Linux; arm64)`,
    buildFlavor: 'prod',
    intelMacBuild: false,
  };

  // ---- Intercept MessagePort handshakes from official renderer ----
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || typeof e.data !== 'object') return;
    const t = e.data.type;
    if (t === 'connect-app-host' ||
        t === 'codex_desktop:connect-app-server-manager' ||
        t === 'codex_desktop:connect-app-data-worker' ||
        t === 'codex-shared-texture-create') {
      record('port-handshake', `${t} (ports=${e.ports ? e.ports.length : 0})`);
    }
  });

  window.addEventListener('error', (e) => {
    record('page-error', `${e.message} (${e.filename}:${e.lineno})`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    record('rejection', String(e.reason));
  });

  connectBridgeWs();
})();
