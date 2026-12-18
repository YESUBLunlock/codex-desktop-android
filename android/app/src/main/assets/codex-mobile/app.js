(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('token') || '';
  const $ = (id) => document.getElementById(id);

  const state = {
    ws: null,
    wsReady: false,
    reqId: 1,
    pending: new Map(),
    codexVersion: '',
    home: '',
    projectsDir: '',
    cwd: localStorage.getItem('codex_mobile_cwd') || '',
    fsPath: '',
    threads: [],
    activeThreadId: null,
    activeTurnId: null,
    streaming: false,
    models: [],
    selectedModel: localStorage.getItem('codex_mobile_model') || '',
    effort: localStorage.getItem('codex_mobile_effort') || 'medium',
    approvalPolicy: localStorage.getItem('codex_mobile_approval') || 'on-request',
    sandboxMode: localStorage.getItem('codex_mobile_sandbox') || 'workspace-write',
    account: null,
    pendingApproval: null,
    itemEls: new Map(),
    itemBuffers: new Map(),
    theme: localStorage.getItem('codex_mobile_theme') || 'dark',
  };

  // ---- Theme ----
  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
    localStorage.setItem('codex_mobile_theme', state.theme);
    $('btn-toggle-theme').textContent = state.theme === 'dark' ? '浅色' : '深色';
    if (window.CodexAndroid && window.CodexAndroid.setThemeColors) {
      window.CodexAndroid.setThemeColors(state.theme === 'dark', state.theme === 'dark' ? '#0D0D0F' : '#FFFFFF');
    }
  }

  // ---- Toast ----
  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
  }

  // ---- REST Helper ----
  async function api(path, options = {}) {
    const headers = Object.assign({ 'X-Codex-Token': TOKEN }, options.headers || {});
    if (options.body && typeof options.body === 'object') {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, Object.assign({}, options, { headers }));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  // ---- JSON-RPC 2.0 over Local WebSocket ----
  function rpc(method, reqParams = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('本地 codex app-server 未连接'));
        return;
      }
      const id = state.reqId++;
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error('请求超时: ' + method));
      }, timeoutMs);
      state.pending.set(id, { resolve, reject, timer });
      state.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: reqParams }));
    });
  }

  function rpcRespond(id, result) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    state.ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
    state.ws = ws;
    setConnectionDot('connecting', '连接原生引擎...');

    ws.onopen = () => {
      state.wsReady = true;
      setConnectionDot('online', shortPath(state.cwd || state.projectsDir || 'projects'));
      bootstrapData();
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === 'bridge_status') {
        if (msg.codexVersion) {
          state.codexVersion = msg.codexVersion;
          $('sidebar-version').textContent = `原生 codex ${msg.codexVersion}`;
        }
        if (msg.home) state.home = msg.home;
        if (msg.projectsDir) {
          state.projectsDir = msg.projectsDir;
          if (!state.cwd) setWorkspace(msg.projectsDir);
        }
        setConnectionDot(msg.alive ? 'online' : 'connecting',
          msg.alive ? shortPath(state.cwd || state.projectsDir) : '引擎重启中...');
        if (msg.initialized) bootstrapData();
        return;
      }

      // Response to our RPC request
      if (msg.id !== undefined && !msg.method) {
        const entry = state.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          state.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
        return;
      }

      // Server-initiated request (approvals / user input)
      if (msg.id !== undefined && msg.method) {
        handleServerRequest(msg);
        return;
      }

      // Server notification
      if (msg.method) {
        handleNotification(msg.method, msg.params || {});
      }
    };

    ws.onclose = () => {
      state.wsReady = false;
      setConnectionDot('offline', '连接断开，正在重连...');
      setTimeout(connectWs, 1500);
    };
  }

  function setConnectionDot(status, label) {
    const dot = $('status-dot');
    dot.className = 'status-dot ' + status;
    if (label) $('header-cwd').textContent = label;
  }

  function shortPath(p) {
    if (!p) return 'projects';
    const parts = p.replace(/\/+$/, '').split('/');
    return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : p;
  }

  function setWorkspace(path) {
    if (!path) return;
    state.cwd = path;
    localStorage.setItem('codex_mobile_cwd', path);
    $('workspace-path-label').textContent = shortPath(path);
    $('header-cwd').textContent = shortPath(path);
  }

  async function bootstrapData() {
    try {
      const st = await api('/api/status');
      if (st.codexVersion) {
        state.codexVersion = st.codexVersion;
        $('sidebar-version').textContent = `原生 codex ${st.codexVersion}`;
      }
      if (st.home) state.home = st.home;
      if (st.projectsDir) {
        state.projectsDir = st.projectsDir;
        if (!state.cwd) setWorkspace(st.projectsDir);
      }
    } catch {}

    await Promise.allSettled([refreshAccount(), refreshModels(), refreshThreads()]);
  }

  async function refreshAccount() {
    try {
      const res = await rpc('account/read', { refreshToken: false });
      state.account = res.account || null;
      const acct = state.account;
      if (acct) {
        const label = acct.email || (acct.type === 'apiKey' ? 'API Key 模式' : acct.type || '已登录');
        const sub = acct.planType ? `ChatGPT ${acct.planType}` : (acct.type === 'apiKey' ? '使用自定义 API Key' : '已连接');
        $('account-name').textContent = label;
        $('account-sub').textContent = sub;
        $('account-avatar').textContent = (label[0] || 'C').toUpperCase();
        $('auth-banner').hidden = true;
      } else {
        $('account-name').textContent = '未登录';
        $('account-sub').textContent = '点击登录 ChatGPT 或配置 API Key';
        $('account-avatar').textContent = '?';
        $('auth-banner').hidden = !res.requiresOpenaiAuth;
      }
    } catch {}
  }

  async function refreshModels() {
    try {
      const res = await rpc('model/list', { includeHidden: false });
      state.models = Array.isArray(res.data) ? res.data : [];
      if (!state.selectedModel && state.models.length > 0) {
        const def = state.models.find((m) => m.isDefault) || state.models[0];
        state.selectedModel = def.model || def.id || '';
      }
      syncControlPills();
    } catch {}
  }

  async function refreshThreads() {
    try {
      const res = await rpc('thread/list', { limit: 40, archived: false });
      state.threads = Array.isArray(res.data) ? res.data : [];
      renderThreadList();
    } catch {}
  }

  function renderThreadList() {
    const container = $('thread-list');
    const q = ($('thread-search').value || '').trim().toLowerCase();
    const list = state.threads.filter((t) => {
      if (!q) return true;
      return (t.preview || '').toLowerCase().includes(q) || (t.cwd || '').toLowerCase().includes(q);
    });
    if (list.length === 0) {
      container.innerHTML = '<div class="empty-hint">暂无匹配对话</div>';
      return;
    }
    container.innerHTML = '';
    for (const t of list) {
      const row = document.createElement('div');
      row.className = 'thread-item' + (t.id === state.activeThreadId ? ' active' : '');
      const main = document.createElement('div');
      main.className = 'thread-item-main';
      const title = document.createElement('div');
      title.className = 'thread-item-title';
      title.textContent = (t.preview || '未命名对话').trim();
      const sub = document.createElement('div');
      sub.className = 'thread-item-sub';
      sub.textContent = shortPath(t.cwd || '');
      main.appendChild(title);
      main.appendChild(sub);
      main.onclick = () => openThread(t.id, t.cwd, title.textContent);

      const del = document.createElement('button');
      del.className = 'thread-del-btn';
      del.textContent = '×';
      del.onclick = async (e) => {
        e.stopPropagation();
        try {
          await rpc('thread/archive', { threadId: t.id });
          if (state.activeThreadId === t.id) startNewThreadUi();
          refreshThreads();
          showToast('已归档对话');
        } catch (err) {
          showToast('归档失败: ' + err.message);
        }
      };

      row.appendChild(main);
      row.appendChild(del);
      container.appendChild(row);
    }
  }

  async function openThread(threadId, cwd, title) {
    closeDrawer();
    try {
      const res = await rpc('thread/resume', { threadId, cwd: cwd || state.cwd || undefined });
      const thread = res.thread || res;
      state.activeThreadId = thread.id || threadId;
      if (thread.cwd) setWorkspace(thread.cwd);
      $('header-title').textContent = title || thread.preview || '对话';
      renderThreadTurns(thread.turns || []);
      renderThreadList();
    } catch (err) {
      showToast('打开对话失败: ' + err.message);
    }
  }

  function startNewThreadUi() {
    state.activeThreadId = null;
    state.activeTurnId = null;
    state.streaming = false;
    state.itemEls.clear();
    state.itemBuffers.clear();
    $('messages').innerHTML = '';
    $('welcome-view').hidden = false;
    $('header-title').textContent = '新对话';
    updateSendButton();
    renderThreadList();
  }

  function renderThreadTurns(turns) {
    $('messages').innerHTML = '';
    state.itemEls.clear();
    state.itemBuffers.clear();
    $('welcome-view').hidden = turns.length > 0;
    for (const turn of turns) {
      const items = Array.isArray(turn.items) ? turn.items : [];
      for (const item of items) {
        renderCompletedItem(item);
      }
    }
    scrollToBottom();
  }

  function renderCompletedItem(item) {
    if (!item || !item.type) return;
    if (item.type === 'userMessage') {
      const text = (item.content || []).map((c) => c.text || '').join('\n').trim();
      if (text) appendUserMessage(text);
    } else if (item.type === 'agentMessage') {
      const el = ensureAssistantBubble(item.id || ('am_' + Math.random()));
      el.innerHTML = renderMarkdown(item.text || '');
      wireCodeCopyButtons(el);
    } else if (item.type === 'reasoning') {
      const text = [].concat(item.summary || [], item.content || []).join('\n').trim();
      if (text) {
        const card = ensureEventCard(item.id || ('r_' + Math.random()), '思考', '思考过程', '');
        card.body.textContent = text;
      }
    } else if (item.type === 'commandExecution') {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : (item.command || '命令');
      const card = ensureEventCard(item.id || ('c_' + Math.random()), '命令', cmd, 'cmd');
      card.body.textContent = item.aggregatedOutput || item.output || '';
    } else if (item.type === 'fileChange') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = changes.map((c) => c.path || '').filter(Boolean).join(', ') || '文件修改';
      const card = ensureEventCard(item.id || ('f_' + Math.random()), 'Diff', summary, 'diff');
      card.body.textContent = changes.map((c) => `--- ${c.path || ''}\n${c.diff || ''}`).join('\n\n');
    }
  }

  // ---- Sending & Streaming ----
  async function sendPrompt(overrideText) {
    if (state.streaming) {
      if (state.activeThreadId && state.activeTurnId) {
        try { await rpc('turn/interrupt', { threadId: state.activeThreadId, turnId: state.activeTurnId }); } catch {}
      }
      state.streaming = false;
      updateSendButton();
      return;
    }

    const input = $('composer-input');
    const text = (overrideText !== undefined ? overrideText : input.value).trim();
    if (!text) return;
    if (overrideText === undefined) {
      input.value = '';
      autoResizeInput();
    }

    $('welcome-view').hidden = true;
    appendUserMessage(text);
    scrollToBottom();

    state.streaming = true;
    updateSendButton();

    try {
      if (!state.activeThreadId) {
        const startRes = await rpc('thread/start', {
          cwd: state.cwd || state.projectsDir || undefined,
          model: state.selectedModel || undefined,
          approvalPolicy: state.approvalPolicy,
          sandbox: state.sandboxMode,
        });
        const thread = startRes.thread || startRes;
        state.activeThreadId = thread.id;
        $('header-title').textContent = text.slice(0, 28);
        refreshThreads();
      }

      const turnParams = {
        threadId: state.activeThreadId,
        input: [{ type: 'text', text }],
        cwd: state.cwd || state.projectsDir || undefined,
        approvalPolicy: state.approvalPolicy,
      };
      if (state.selectedModel) turnParams.model = state.selectedModel;
      if (state.effort) turnParams.effort = state.effort;

      const turnRes = await rpc('turn/start', turnParams);
      state.activeTurnId = (turnRes.turn && turnRes.turn.id) || turnRes.turnId || null;
    } catch (err) {
      state.streaming = false;
      updateSendButton();
      appendSystemError('发送失败：' + err.message);
    }
  }

  function handleNotification(method, p) {
    if (method === 'turn/started') {
      state.streaming = true;
      state.activeTurnId = (p.turn && p.turn.id) || p.turnId || state.activeTurnId;
      updateSendButton();
      return;
    }
    if (method === 'turn/completed') {
      state.streaming = false;
      state.activeTurnId = null;
      updateSendButton();
      if (p.turn && p.turn.error && p.turn.error.message) {
        appendSystemError(p.turn.error.message);
      }
      refreshThreads();
      return;
    }
    if (method === 'account/updated' || method === 'account/login/completed') {
      refreshAccount();
      refreshModels();
      if (method === 'account/login/completed') {
        closeAllSheets();
        showToast(p.success ? '登录成功' : ('登录失败: ' + (p.error || '')));
      }
      return;
    }
    if (method === 'item/started' && p.item) {
      const it = p.item;
      if (it.type === 'agentMessage') ensureAssistantBubble(it.id);
      else if (it.type === 'reasoning') ensureEventCard(it.id, '思考', '思考中...', '');
      else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : (it.command || '执行命令');
        ensureEventCard(it.id, '命令', cmd, 'cmd');
      } else if (it.type === 'fileChange') {
        ensureEventCard(it.id, 'Diff', '修改文件...', 'diff');
      }
      scrollToBottom();
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const id = p.itemId || 'am_live';
      const next = (state.itemBuffers.get(id) || '') + (p.delta || '');
      state.itemBuffers.set(id, next);
      const el = ensureAssistantBubble(id);
      el.innerHTML = renderMarkdown(next);
      wireCodeCopyButtons(el);
      scrollToBottom();
      return;
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const id = p.itemId || 'r_live';
      const next = (state.itemBuffers.get(id) || '') + (p.delta || '');
      state.itemBuffers.set(id, next);
      const card = ensureEventCard(id, '思考', '思考中...', '');
      card.body.textContent = next;
      scrollToBottom();
      return;
    }
    if (method === 'item/commandExecution/outputDelta') {
      const id = p.itemId || 'c_live';
      const next = (state.itemBuffers.get(id) || '') + (p.delta || '');
      state.itemBuffers.set(id, next);
      const card = ensureEventCard(id, '命令', '执行输出', 'cmd');
      card.body.textContent = next;
      scrollToBottom();
      return;
    }
    if (method === 'item/fileChange/outputDelta') {
      const id = p.itemId || 'f_live';
      const next = (state.itemBuffers.get(id) || '') + (p.delta || '');
      state.itemBuffers.set(id, next);
      const card = ensureEventCard(id, 'Diff', '文件改动', 'diff');
      card.body.textContent = next;
      scrollToBottom();
      return;
    }
    if (method === 'item/completed' && p.item) {
      const it = p.item;
      if (it.type === 'agentMessage' && it.text) {
        const el = ensureAssistantBubble(it.id);
        el.innerHTML = renderMarkdown(it.text);
        wireCodeCopyButtons(el);
      } else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : (it.command || '命令');
        const exitSuffix = it.exitCode !== undefined ? ` (exit ${it.exitCode})` : '';
        const card = ensureEventCard(it.id, '命令', cmd + exitSuffix, it.exitCode ? 'err' : 'cmd');
        if (it.aggregatedOutput) card.body.textContent = it.aggregatedOutput;
      }
      scrollToBottom();
    }
  }

  function handleServerRequest(msg) {
    const m = msg.method || '';
    const p = msg.params || {};
    state.pendingApproval = { id: msg.id, method: m, params: p };
    if (m.includes('commandExecution/requestApproval')) {
      $('approval-title').textContent = '允许执行命令？';
      const cmd = Array.isArray(p.command) ? p.command.join(' ') : (p.command || JSON.stringify(p, null, 2));
      $('approval-body').textContent = `目录：${p.cwd || state.cwd}\n命令：${cmd}\n${p.reason ? '原因：' + p.reason : ''}`;
      openSheet('approval-sheet');
    } else if (m.includes('fileChange/requestApproval')) {
      $('approval-title').textContent = '允许修改文件？';
      $('approval-body').textContent = p.reason || JSON.stringify(p, null, 2);
      openSheet('approval-sheet');
    } else {
      $('approval-title').textContent = '确认操作: ' + m;
      $('approval-body').textContent = JSON.stringify(p, null, 2);
      openSheet('approval-sheet');
    }
  }

  function resolveApproval(decision) {
    const req = state.pendingApproval;
    if (!req) return;
    state.pendingApproval = null;
    closeAllSheets();
    rpcRespond(req.id, { decision });
  }

  // ---- DOM Helpers ----
  function appendUserMessage(text) {
    const row = document.createElement('div');
    row.className = 'msg-row user';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble user';
    bubble.textContent = text;
    row.appendChild(bubble);
    $('messages').appendChild(row);
  }

  function appendSystemError(text) {
    const card = ensureEventCard('err_' + Date.now(), '错误', text, 'err');
    card.body.textContent = text;
    card.details.open = true;
    scrollToBottom();
  }

  function ensureAssistantBubble(id) {
    if (state.itemEls.has(id)) return state.itemEls.get(id);
    const row = document.createElement('div');
    row.className = 'msg-row assistant';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble assistant';
    row.appendChild(bubble);
    $('messages').appendChild(row);
    state.itemEls.set(id, bubble);
    return bubble;
  }

  function ensureEventCard(id, tag, summaryText, tagClass) {
    if (state.itemEls.has(id)) {
      const existing = state.itemEls.get(id);
      if (summaryText) existing.summary.textContent = summaryText;
      if (tagClass) existing.tag.className = 'event-tag ' + tagClass;
      return existing;
    }
    const details = document.createElement('details');
    details.className = 'event-card';
    const summaryEl = document.createElement('summary');
    const tagEl = document.createElement('span');
    tagEl.className = 'event-tag ' + (tagClass || '');
    tagEl.textContent = tag;
    const textEl = document.createElement('span');
    textEl.className = 'event-summary-text';
    textEl.textContent = summaryText;
    summaryEl.appendChild(tagEl);
    summaryEl.appendChild(textEl);
    const bodyEl = document.createElement('pre');
    bodyEl.className = 'event-body';
    details.appendChild(summaryEl);
    details.appendChild(bodyEl);
    $('messages').appendChild(details);
    const ref = { details, tag: tagEl, summary: textEl, body: bodyEl };
    state.itemEls.set(id, ref);
    return ref;
  }

  function scrollToBottom() {
    const el = $('chat-scroll');
    el.scrollTop = el.scrollHeight;
  }

  function updateSendButton() {
    const btn = $('btn-send');
    btn.classList.toggle('streaming', state.streaming);
    $('icon-send').hidden = state.streaming;
    $('icon-stop').hidden = !state.streaming;
  }

  function syncControlPills() {
    const m = state.models.find((x) => (x.model || x.id) === state.selectedModel);
    $('pill-model-val').textContent = (m && (m.displayName || m.model)) || state.selectedModel || '默认';
    $('pill-effort-val').textContent = state.effort;
    $('pill-approval-val').textContent = state.approvalPolicy;
    $('pill-sandbox-val').textContent = state.sandboxMode.replace('-write', '').replace('danger-full-access', 'full');
  }

  // ---- Lightweight Safe Markdown Renderer ----
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderMarkdown(md) {
    const blocks = [];
    let text = String(md || '').replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push(`<div class="code-block"><div class="code-block-header"><span>${escapeHtml(lang || 'code')}</span><button class="code-copy-btn" data-copy="1">复制</button></div><pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`);
      return `\u0000BLOCK_${idx}\u0000`;
    });
    text = escapeHtml(text);
    text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');
    text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" style="color:var(--accent)">$1</a>');
    const paras = text.split(/\n{2,}/).map((p) => {
      const trimmed = p.trim();
      if (!trimmed) return '';
      if (trimmed.startsWith('<h') || trimmed.startsWith('\u0000BLOCK_')) return trimmed;
      return '<p>' + trimmed.replace(/\n/g, '<br>') + '</p>';
    }).join('');
    return paras.replace(/\u0000BLOCK_(\d+)\u0000/g, (_, i) => blocks[Number(i)] || '');
  }

  function wireCodeCopyButtons(root) {
    root.querySelectorAll('.code-copy-btn').forEach((btn) => {
      if (btn.dataset.wired) return;
      btn.dataset.wired = '1';
      btn.onclick = () => {
        const code = btn.closest('.code-block')?.querySelector('code')?.textContent || '';
        copyText(code);
        showToast('已复制代码');
      };
    });
  }

  function copyText(text) {
    if (window.CodexAndroid && window.CodexAndroid.copyToClipboard) {
      window.CodexAndroid.copyToClipboard(text);
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  }

  // ---- Drawer & Bottom Sheets ----
  function openDrawer() {
    $('sidebar').classList.add('open');
    $('sidebar').setAttribute('aria-hidden', 'false');
    $('drawer-backdrop').hidden = false;
  }
  function closeDrawer() {
    $('sidebar').classList.remove('open');
    $('sidebar').setAttribute('aria-hidden', 'true');
    $('drawer-backdrop').hidden = true;
  }
  function openSheet(id) {
    closeAllSheets(false);
    $('sheet-backdrop').hidden = false;
    $(id).hidden = false;
  }
  function closeAllSheets(hideBackdrop = true) {
    ['picker-sheet', 'approval-sheet', 'tools-sheet', 'account-sheet', 'settings-sheet', 'logs-sheet']
      .forEach((id) => { $(id).hidden = true; });
    if (hideBackdrop) $('sheet-backdrop').hidden = true;
  }

  function showPicker(title, options, currentVal, onSelect) {
    $('picker-title').textContent = title;
    const list = $('picker-list');
    list.innerHTML = '';
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.className = 'sheet-option' + (opt.value === currentVal ? ' selected' : '');
      btn.innerHTML = `<div><div class="sheet-option-title">${escapeHtml(opt.label)}</div>${opt.sub ? `<div class="sheet-option-sub">${escapeHtml(opt.sub)}</div>` : ''}</div><span>${opt.value === currentVal ? '✓' : ''}</span>`;
      btn.onclick = () => {
        closeAllSheets();
        onSelect(opt.value);
      };
      list.appendChild(btn);
    }
    openSheet('picker-sheet');
  }

  // ---- Terminal, Git & File Browser ----
  async function runTerminalCommand(cmd) {
    const out = $('terminal-output');
    out.textContent += `\n$ ${cmd}\n`;
    out.scrollTop = out.scrollHeight;
    try {
      const res = await api('/api/terminal/exec', { method: 'POST', body: { command: cmd, cwd: state.cwd } });
      if (res.stdout) out.textContent += res.stdout;
      if (res.stderr) out.textContent += res.stderr;
      if (res.timedOut) out.textContent += '\n[超时中止]';
      out.textContent += `\n[exit ${res.exitCode}]\n`;
    } catch (err) {
      out.textContent += `[错误: ${err.message}]\n`;
    }
    out.scrollTop = out.scrollHeight;
  }

  async function loadGitView() {
    try {
      const st = await api('/api/git/status?cwd=' + encodeURIComponent(state.cwd || ''));
      $('git-branch-badge').textContent = st.isGitRepo ? ('分支: ' + (st.branch || 'HEAD')) : '非 Git 仓库';
      $('git-status-view').textContent = st.isGitRepo ? (st.status || '工作区干净，无未提交改动') : '当前工作区不是 Git 仓库';
      if (st.isGitRepo) {
        const diff = await api('/api/git/diff?cwd=' + encodeURIComponent(state.cwd || ''));
        $('git-diff-view').textContent = diff.diff || '暂无未暂存 Diff';
      } else {
        $('git-diff-view').textContent = '';
      }
    } catch (err) {
      $('git-status-view').textContent = '加载失败: ' + err.message;
    }
  }

  async function loadFsDir(path) {
    try {
      const res = await api('/api/fs/list?path=' + encodeURIComponent(path || state.cwd || state.projectsDir || ''));
      state.fsPath = res.path;
      $('fs-current-path').textContent = res.path;
      const list = $('fs-list');
      list.innerHTML = '';
      for (const item of res.items || []) {
        const row = document.createElement('div');
        row.className = 'fs-item';
        row.textContent = (item.isDir ? '📁 ' : '📄 ') + item.name;
        if (item.isDir) row.onclick = () => loadFsDir(item.path);
        list.appendChild(row);
      }
      $('btn-fs-up').onclick = () => loadFsDir(res.parent);
    } catch (err) {
      showToast('无法读取目录: ' + err.message);
    }
  }

  // ---- Auto-resize Composer ----
  function autoResizeInput() {
    const ta = $('composer-input');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 132) + 'px';
  }

  // ---- Android Native Callbacks ----
  window.__codexOnFolderPicked = (path) => {
    if (path) {
      setWorkspace(path);
      closeAllSheets();
      showToast('已切换工作区: ' + shortPath(path));
    }
  };

  window.__codexHandleBack = () => {
    if (!$('sheet-backdrop').hidden) {
      closeAllSheets();
      return true;
    }
    if ($('sidebar').classList.contains('open')) {
      closeDrawer();
      return true;
    }
    return false;
  };

  // ---- Wire Events ----
  $('btn-open-drawer').onclick = openDrawer;
  $('btn-close-drawer').onclick = closeDrawer;
  $('drawer-backdrop').onclick = closeDrawer;
  $('sheet-backdrop').onclick = () => closeAllSheets();
  document.querySelectorAll('.sheet-close').forEach((b) => { b.onclick = () => closeAllSheets(); });

  $('btn-new-thread').onclick = startNewThreadUi;
  $('btn-refresh-threads').onclick = refreshThreads;
  $('thread-search').oninput = renderThreadList;

  $('composer-input').oninput = autoResizeInput;
  $('composer-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 768) {
      e.preventDefault();
      sendPrompt();
    }
  });
  $('btn-send').onclick = () => sendPrompt();

  document.querySelectorAll('.prompt-chip').forEach((btn) => {
    btn.onclick = () => sendPrompt(btn.dataset.prompt);
  });

  // Control Pills
  $('pill-model').onclick = () => {
    const opts = state.models.length > 0
      ? state.models.map((m) => ({ value: m.model || m.id, label: m.displayName || m.model || m.id, sub: m.description || '' }))
      : [
          { value: 'gpt-5.2-codex', label: 'gpt-5.2-codex', sub: '默认 Codex 模型' },
          { value: 'gpt-5.1-codex', label: 'gpt-5.1-codex', sub: '高速编码模型' },
          { value: 'o3', label: 'o3', sub: '深度推理模型' },
        ];
    showPicker('选择模型', opts, state.selectedModel, (val) => {
      state.selectedModel = val;
      localStorage.setItem('codex_mobile_model', val);
      syncControlPills();
    });
  };

  $('pill-effort').onclick = () => {
    showPicker('思考强度 (Reasoning Effort)', [
      { value: 'low', label: 'low', sub: '快速响应，轻量思考' },
      { value: 'medium', label: 'medium', sub: '速度与深度平衡（推荐）' },
      { value: 'high', label: 'high', sub: '更深入的复杂推理' },
      { value: 'xhigh', label: 'xhigh', sub: '极致推理强度' },
    ], state.effort, (val) => {
      state.effort = val;
      localStorage.setItem('codex_mobile_effort', val);
      syncControlPills();
    });
  };

  $('pill-approval').onclick = () => {
    showPicker('命令审批策略', [
      { value: 'on-request', label: 'on-request', sub: '必要时弹窗请求确认（推荐）' },
      { value: 'untrusted', label: 'untrusted', sub: '仅自动允许安全只读命令' },
      { value: 'never', label: 'never', sub: '全自动执行，不再弹窗询问' },
    ], state.approvalPolicy, (val) => {
      state.approvalPolicy = val;
      localStorage.setItem('codex_mobile_approval', val);
      syncControlPills();
    });
  };

  $('pill-sandbox').onclick = () => {
    showPicker('沙箱权限', [
      { value: 'workspace-write', label: 'workspace-write', sub: '允许读写当前工作区（推荐）' },
      { value: 'read-only', label: 'read-only', sub: '只读分析，禁止修改文件' },
      { value: 'danger-full-access', label: 'danger-full-access', sub: '完全访问权限' },
    ], state.sandboxMode, (val) => {
      state.sandboxMode = val;
      localStorage.setItem('codex_mobile_sandbox', val);
      syncControlPills();
    });
  };

  // Approvals
  $('btn-approve-once').onclick = () => resolveApproval('accept');
  $('btn-approve-session').onclick = () => resolveApproval('acceptForSession');
  $('btn-approve-decline').onclick = () => resolveApproval('decline');

  // Tools Sheet (Terminal / Git / Files)
  function openToolsTab(tabName) {
    closeDrawer();
    openSheet('tools-sheet');
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tabName));
    if (tabName === 'git') loadGitView();
    if (tabName === 'files') loadFsDir(state.cwd || state.projectsDir);
  }

  $('btn-open-tools-sheet').onclick = () => openToolsTab('terminal');
  $('btn-pick-workspace').onclick = () => openToolsTab('files');
  $('btn-header-workspace').onclick = () => openToolsTab('files');

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => openToolsTab(btn.dataset.tab);
  });
  document.querySelectorAll('.cmd-chip[data-cmd]').forEach((btn) => {
    btn.onclick = () => runTerminalCommand(btn.dataset.cmd);
  });
  $('btn-run-cmd').onclick = () => {
    const inp = $('terminal-cmd');
    const cmd = inp.value.trim();
    if (!cmd) return;
    inp.value = '';
    runTerminalCommand(cmd);
  };
  $('terminal-cmd').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-run-cmd').click();
  });
  $('btn-refresh-git').onclick = loadGitView;
  $('btn-fs-use').onclick = () => {
    if (state.fsPath) {
      setWorkspace(state.fsPath);
      closeAllSheets();
      showToast('已切换工作区: ' + shortPath(state.fsPath));
    }
  };
  $('btn-fs-native-picker').onclick = () => {
    if (window.CodexAndroid && window.CodexAndroid.pickFolder) window.CodexAndroid.pickFolder();
  };
  $('btn-fs-projects').onclick = () => loadFsDir(state.projectsDir);
  $('btn-fs-sdcard').onclick = () => loadFsDir('/sdcard');

  // Account & Auth
  function openAccountSheet() {
    closeDrawer();
    $('account-status-box').textContent = state.account
      ? `当前账号：${state.account.email || state.account.type}\n计划：${state.account.planType || 'API Key'}`
      : '当前未登录。可选择浏览器登录 ChatGPT，或填写 API Key / 自定义接口。';
    openSheet('account-sheet');
  }
  $('btn-account').onclick = openAccountSheet;
  $('btn-banner-login').onclick = openAccountSheet;

  $('btn-oauth-login').onclick = async () => {
    try {
      const res = await rpc('account/login/start', { type: 'chatgpt' });
      if (res.authUrl) {
        if (window.CodexAndroid && window.CodexAndroid.openExternalUrl) {
          window.CodexAndroid.openExternalUrl(res.authUrl);
        } else {
          window.open(res.authUrl, '_blank');
        }
        showToast('已在浏览器打开登录页面，完成后返回即可');
      }
    } catch (err) {
      showToast('发起 OAuth 失败: ' + err.message);
    }
  };

  $('btn-device-login').onclick = async () => {
    try {
      const res = await rpc('account/login/start', { type: 'chatgptDeviceCode' });
      const box = $('device-code-box');
      box.hidden = false;
      box.textContent = `验证码：${res.userCode || res.code || JSON.stringify(res)}\n登录地址：${res.verificationUri || res.authUrl || 'https://auth.openai.com/device'}`;
      if (res.verificationUri && window.CodexAndroid) {
        window.CodexAndroid.openExternalUrl(res.verificationUri);
      }
    } catch (err) {
      showToast('设备码登录不可用: ' + err.message);
    }
  };

  $('btn-save-apikey').onclick = async () => {
    const apiKey = $('input-api-key').value.trim();
    const baseUrl = $('input-base-url').value.trim();
    const customModel = $('input-custom-model').value.trim();
    try {
      if (baseUrl || customModel) {
        const cfg = await api('/api/config');
        let content = cfg.content || '';
        if (customModel) {
          content = content.replace(/^model\s*=.*$/gm, '').trim();
          content = `model = "${customModel}"\n` + content;
          state.selectedModel = customModel;
          localStorage.setItem('codex_mobile_model', customModel);
        }
        if (baseUrl) {
          content = content.replace(/^openai_base_url\s*=.*$/gm, '').trim();
          content = `openai_base_url = "${baseUrl}"\n` + content;
        }
        await api('/api/config', { method: 'POST', body: { content: content.trim() + '\n' } });
      }
      if (apiKey) {
        await rpc('account/login/start', { type: 'apiKey', apiKey });
      }
      await refreshAccount();
      await refreshModels();
      syncControlPills();
      closeAllSheets();
      showToast('API 配置已保存');
    } catch (err) {
      showToast('保存失败: ' + err.message);
    }
  };

  $('btn-logout').onclick = async () => {
    try {
      await rpc('account/logout', {});
      await refreshAccount();
      showToast('已退出登录');
    } catch (err) {
      showToast('退出失败: ' + err.message);
    }
  };

  // Settings & Logs & Android Tools
  $('btn-android-tools').onclick = () => {
    closeDrawer();
    if (window.CodexAndroid && window.CodexAndroid.openAndroidTools) window.CodexAndroid.openAndroidTools();
  };
  $('btn-toggle-theme').onclick = () => applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  $('btn-open-settings').onclick = async () => {
    closeDrawer();
    try {
      const res = await api('/api/config');
      $('config-toml-editor').value = res.content || '';
    } catch {}
    openSheet('settings-sheet');
  };
  $('btn-save-config').onclick = async () => {
    try {
      await api('/api/config', { method: 'POST', body: { content: $('config-toml-editor').value } });
      showToast('config.toml 已保存，可点击重启原生引擎生效');
    } catch (err) {
      showToast('保存失败: ' + err.message);
    }
  };
  $('btn-restart-backend').onclick = async () => {
    try {
      await api('/api/restart', { method: 'POST' });
      closeAllSheets();
      showToast('正在重启原生 codex 引擎...');
    } catch (err) {
      showToast('重启失败: ' + err.message);
    }
  };

  async function refreshLogs() {
    try {
      const res = await api('/api/logs');
      $('logs-view').textContent = (res.logs || []).join('\n') || '暂无日志输出';
    } catch (err) {
      $('logs-view').textContent = '读取日志失败: ' + err.message;
    }
  }
  $('btn-open-logs').onclick = () => { closeDrawer(); openSheet('logs-sheet'); refreshLogs(); };
  $('btn-refresh-logs').onclick = refreshLogs;
  $('btn-copy-logs').onclick = () => { copyText($('logs-view').textContent); showToast('已复制日志'); };

  // ---- Init ----
  applyTheme(state.theme);
  syncControlPills();
  if (state.cwd) setWorkspace(state.cwd);
  connectWs();
})();
