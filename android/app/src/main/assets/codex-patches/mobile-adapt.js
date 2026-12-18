(() => {
  'use strict';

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
    if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    }
    const trigger = document.querySelector(SIDEBAR_TRIGGER);
    if (isCompact() && trigger && trigger.getAttribute('aria-expanded') === 'true') {
      trigger.click();
      return true;
    }
    return false;
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', reconcileSidebar);
  } else {
    reconcileSidebar();
  }
})();
