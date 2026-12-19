(() => {
  'use strict';

  const compact = window.matchMedia('(max-width: 950px)');
  const frameSelector = '[data-app-shell-frame]';
  const triggerSelector = '[data-app-shell-sidebar-trigger][aria-controls="app-shell-sidebar"][aria-expanded]';
  const drawerSelector = '.app-shell-left-panel, [data-testid="app-shell-floating-left-panel"]';
  const workspaceSelector = '[data-app-shell-workspace-row]';
  const navSelector = [
    '[data-app-action-sidebar-thread-row]',
    '[data-app-action-sidebar-thread-id]',
    '[data-sidebar-navigation-root] a[href="/"]',
    '[data-sidebar-navigation-root] [data-sidebar-destination]',
  ].join(',');
  const overlaySelector = [
    '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]',
    '[role="listbox"][data-state="open"]',
    '[data-radix-popper-content-wrapper] [role="listbox"]',
    ...(CSS.supports('selector(:popover-open)') ? ['[popover]:popover-open'] : []),
  ].join(',');
  const root = document.documentElement;
  let theme;
  let initializedCompact = false;
  let frameRequest = 0;
  let backdrop;
  let dispatchingOverlayBack = false;
  let loadingTimer = null;
  let reportedLoader = null;

  function blockingLoader() {
    // The renderer also shows a full-page spinner during onboarding and
    // route transitions, after its initial ready signal.
    return Array.from(document.querySelectorAll(
      '.startup-loader, [role="presentation"] [class*="delayedBlossom-"]',
    )).map(el => el.closest('[role="presentation"]') || el).find(el => {
      if (!visible(el)) return false;
      const bounds = el.getBoundingClientRect();
      return bounds.width >= window.innerWidth * 0.85 && bounds.height >= window.innerHeight * 0.85;
    });
  }

  function watchBlockingLoader() {
    if (!window.CodexAndroid?.reportRendererStatus) return;
    const loader = blockingLoader();
    if (!loader) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
      if (reportedLoader) window.CodexAndroid.reportRendererStatus('route-recovered');
      reportedLoader = null;
    } else if (loadingTimer === null && loader !== reportedLoader) {
      loadingTimer = setTimeout(() => {
        loadingTimer = null;
        const current = blockingLoader();
        if (!current || document.visibilityState === 'hidden') return;
        reportedLoader = current;
        window.CodexAndroid.reportRendererStatus('route-stalled');
      }, 25000);
    }
  }

  function visible(el) {
    return el.getClientRects().length > 0 &&
      !el.closest('[hidden], [inert], [aria-hidden="true"], [data-state="closed"]') &&
      getComputedStyle(el).visibility === 'visible';
  }

  function getTrigger() {
    const triggers = Array.from(document.querySelectorAll(triggerSelector)).filter(
      (el) => !el.disabled && visible(el),
    );
    return triggers.find((el) => !el.closest(drawerSelector)) || triggers[0];
  }

  function isExpanded(trigger) {
    return trigger?.getAttribute('aria-expanded') === 'true';
  }

  function closeDrawer({ restoreFocus = true } = {}) {
    const trigger = getTrigger();
    if (!compact.matches || !isExpanded(trigger)) return false;
    trigger.click();
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    return true;
  }

  function reconcile() {
    frameRequest = 0;
    watchBlockingLoader();
    const nextTheme = root.dataset.theme === 'light' ? 'light' : 'dark';
    if (nextTheme !== theme && window.CodexAndroid?.setThemeColors) {
      theme = nextTheme;
      window.CodexAndroid.setThemeColors(theme === 'dark', theme === 'dark' ? '#0D0D0F' : '#FFFFFF');
    }

    // WebView versions differ on whether the IME resizes the layout viewport.
    // Use the visible area where available without manually subtracting IME insets.
    const viewport = window.visualViewport;
    const height = Math.round(viewport?.height ?? window.innerHeight);
    if (height > 0 && (!viewport || Math.abs(viewport.scale - 1) < 0.01)) {
      const value = `${height}px`;
      if (root.style.getPropertyValue('--codex-android-viewport-height') !== value) {
        root.style.setProperty('--codex-android-viewport-height', value);
      }
    }

    const frame = document.querySelector(frameSelector);
    const workspace = frame?.querySelector(workspaceSelector);
    const trigger = getTrigger();
    if (!compact.matches) initializedCompact = false;
    let expanded = Boolean(compact.matches && workspace && isExpanded(trigger));
    if (compact.matches && workspace && trigger && !initializedCompact) {
      initializedCompact = true;
      if (expanded && closeDrawer({ restoreFocus: false })) expanded = false;
    }
    if (frame) frame.toggleAttribute('data-codex-mobile-drawer-open', expanded);
    if (workspace && !backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'codex-mobile-drawer-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.hidden = true;
      backdrop.addEventListener('click', () => closeDrawer());
    }
    if (backdrop) {
      if (expanded && backdrop.parentNode !== workspace) workspace.append(backdrop);
      if (!expanded && backdrop.isConnected) backdrop.remove();
      backdrop.hidden = !expanded;
    }
  }

  function schedule() {
    if (!frameRequest) frameRequest = requestAnimationFrame(reconcile);
  }

  document.addEventListener('click', (event) => {
    if (!compact.matches || !isExpanded(getTrigger()) || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element && event.target;
    if (!target || !target.closest('#app-shell-sidebar') ||
        target.closest('[aria-haspopup], [role="menu"], [data-state="open"][aria-expanded]')) return;
    const control = target.closest('a, button, [role="button"], [role="link"]');
    const knownNavigation = Boolean(target.closest(navSelector));
    const href = location.href;
    const key = history.state?.key ?? history.state?.idx;
    if (!control && !knownNavigation) return;
    requestAnimationFrame(() => {
      // The React router can prevent the default link click and start a new
      // chat at the same URL. Its history key changes for that navigation.
      if (!Array.from(document.querySelectorAll(overlaySelector)).some(visible) &&
          (knownNavigation || location.href !== href ||
           (history.state?.key ?? history.state?.idx) !== key)) {
        closeDrawer({ restoreFocus: false });
      }
    });
  }, true);

  window.__codexHandleBack = () => {
    const overlays = Array.from(document.querySelectorAll(overlaySelector)).filter(visible);
    const top = overlays[overlays.length - 1];
    if (top) {
      const active = document.activeElement;
      const target = active && top.contains(active) ? active : top;
      dispatchingOverlayBack = true;
      try {
        target.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, composed: true,
        }));
      } finally {
        dispatchingOverlayBack = false;
      }
      return true;
    }
    if (closeDrawer()) return true;
    // Settings uses the desktop renderer's in-memory router, so Android's
    // WebView history cannot close it.
    if (Array.from(document.querySelectorAll('[data-settings-panel]')).some(visible)) {
      window.postMessage({ type: 'navigate-back' }, window.location.origin);
      return true;
    }
    return false;
  };
  document.addEventListener('keydown', (event) => {
    if (!dispatchingOverlayBack && event.key === 'Escape' && !event.defaultPrevented &&
        !Array.from(document.querySelectorAll(overlaySelector)).some(visible) && closeDrawer()) {
      event.preventDefault();
    }
  });

  function start() {
    new MutationObserver(schedule).observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['aria-expanded', 'data-app-shell-sidebar-open'],
    });
    new MutationObserver(schedule).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    if (compact.addEventListener) compact.addEventListener('change', schedule);
    else compact.addListener(schedule);
    window.addEventListener('resize', schedule, { passive: true });
    document.addEventListener('visibilitychange', schedule);
    window.visualViewport?.addEventListener('resize', schedule, { passive: true });
    reconcile();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
