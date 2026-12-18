(() => {
  'use strict';

  const TOKEN = window.__CODEX_TOKEN__ || new URLSearchParams(location.search).get('token') || '';
  const SIDEBAR_TRIGGER = '[data-app-shell-sidebar-trigger][aria-controls="app-shell-sidebar"][aria-expanded]';
  const isCompact = () => window.innerWidth <= 950;

  // ---- 1. Sync official data-theme to Android status/nav bars ----
  function syncAndroidTheme() {
    const theme = document.documentElement.dataset.theme || 'dark';
    const isDark = theme !== 'light';
    if (window.CodexAndroid && window.CodexAndroid.setThemeColors) {
      window.CodexAndroid.setThemeColors(isDark, isDark ? '#0D0D0F' : '#FFFFFF');
    }
  }
  syncAndroidTheme();
  new MutationObserver(syncAndroidTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class'],
  });

  // ---- 2. Mobile drawer backdrop & auto-collapse for official #app-shell-sidebar ----
  let backdropEl = null;
  let initialCollapsedDone = false;

  function ensureBackdrop() {
    if (backdropEl) return backdropEl;
    backdropEl = document.createElement('div');
    backdropEl.id = 'codex-mobile-drawer-backdrop';
    backdropEl.hidden = true;
    backdropEl.addEventListener('click', () => {
      const trigger = document.querySelector(SIDEBAR_TRIGGER);
      if (trigger && trigger.getAttribute('aria-expanded') === 'true') {
        trigger.click();
      }
    });
    document.body.appendChild(backdropEl);
    return backdropEl;
  }

  function reconcileSidebar() {
    const trigger = document.querySelector(SIDEBAR_TRIGGER);
    if (!trigger) return;
    const expanded = trigger.getAttribute('aria-expanded') === 'true';

    // Collapse desktop sidebar once on initial mobile boot so chat takes 100% width
    if (!initialCollapsedDone && isCompact() && expanded) {
      initialCollapsedDone = true;
      trigger.click();
      return;
    }

    const bd = ensureBackdrop();
    bd.hidden = !(isCompact() && expanded);
  }

  // Auto-close sidebar drawer after selecting a thread on mobile
  document.addEventListener('click', (e) => {
    if (!isCompact()) return;
    const sidebar = document.querySelector('#app-shell-sidebar');
    if (!sidebar || !sidebar.contains(e.target)) return;
    const item = e.target.closest('[data-sidebar-navigation-root] a, [data-sidebar-navigation-root] button');
    if (item && !item.matches(SIDEBAR_TRIGGER)) {
      setTimeout(() => {
        const trigger = document.querySelector(SIDEBAR_TRIGGER);
        if (trigger && trigger.getAttribute('aria-expanded') === 'true') {
          trigger.click();
        }
      }, 120);
    }
  }, true);

  new MutationObserver(reconcileSidebar).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-expanded'],
  });
  window.addEventListener('resize', reconcileSidebar);

  // ---- 3. Android Back Button handler ----
  window.__codexHandleBack = () => {
    const menu = document.getElementById('codex-android-menu');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      return true;
    }
    // Close open Radix dialog/popover via Escape
    if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    }
    // Close mobile sidebar drawer if expanded
    const trigger = document.querySelector(SIDEBAR_TRIGGER);
    if (isCompact() && trigger && trigger.getAttribute('aria-expanded') === 'true') {
      trigger.click();
      return true;
    }
    return false;
  };

  // ---- 4. Compact Android Tools / Fallback / Diagnostics Floating Menu ----
  function mountAndroidFab() {
    if (document.getElementById('codex-android-fab')) return;
    const fab = document.createElement('button');
    fab.id = 'codex-android-fab';
    fab.type = 'button';
    fab.textContent = '⚙';
    fab.title = 'Android 工具与诊断';

    const menu = document.createElement('div');
    menu.id = 'codex-android-menu';
    menu.hidden = true;
    menu.innerHTML = `
      <h3>Codex 原生移动桥接</h3>
      <div class="cam-grid">
        <button id="cam-fallback" class="primary">切换轻量原生移动版 UI</button>
        <button id="cam-tools">Android 工具 / 控屏</button>
        <button id="cam-restart">重启 codex 引擎</button>
        <button id="cam-close">关闭菜单</button>
      </div>
      <pre id="cam-logs">加载诊断日志...</pre>
    `;

    fab.onclick = async () => {
      menu.hidden = !menu.hidden;
      if (!menu.hidden) {
        const logEl = document.getElementById('cam-logs');
        let backendLogs = [];
        try {
          const r = await fetch('/api/logs?token=' + encodeURIComponent(TOKEN));
          const j = await r.json();
          backendLogs = j.logs || [];
        } catch {}
        const shimLogs = window.__codexShimLog || [];
        logEl.textContent =
          '=== Electron IPC Shim ===\n' + (shimLogs.slice(-18).join('\n') || '(无)') +
          '\n\n=== Native codex app-server ===\n' + (backendLogs.slice(-15).join('\n') || '(无)');
      }
    };

    document.body.appendChild(fab);
    document.body.appendChild(menu);

    document.getElementById('cam-fallback').onclick = () => {
      location.href = '/__mobile_fallback/index.html?token=' + encodeURIComponent(TOKEN);
    };
    document.getElementById('cam-tools').onclick = () => {
      menu.hidden = true;
      if (window.CodexAndroid && window.CodexAndroid.openAndroidTools) {
        window.CodexAndroid.openAndroidTools();
      }
    };
    document.getElementById('cam-restart').onclick = () => {
      menu.hidden = true;
      if (window.CodexAndroid && window.CodexAndroid.restartBackend) {
        window.CodexAndroid.restartBackend();
      }
    };
    document.getElementById('cam-close').onclick = () => { menu.hidden = true; };
  }

  // If official webview stays stuck on startup-loader after 10s, surface a gentle banner to inspect or switch
  setTimeout(() => {
    const loader = document.querySelector('#root > .startup-loader');
    const sidebar = document.querySelector('#app-shell-sidebar');
    if (loader && !sidebar && document.getElementById('codex-android-fab')) {
      const fab = document.getElementById('codex-android-fab');
      fab.style.background = '#10a37f';
    }
  }, 10000);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { mountAndroidFab(); reconcileSidebar(); });
  } else {
    mountAndroidFab();
    reconcileSidebar();
  }
})();
