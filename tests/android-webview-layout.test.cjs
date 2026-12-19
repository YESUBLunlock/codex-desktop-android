const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const assets = path.resolve(__dirname, '../android/app/src/main/assets/codex-patches');
const script = readFileSync(path.join(assets, 'mobile-adapt.js'), 'utf8');
const css = readFileSync(path.join(assets, 'mobile-layout.css'), 'utf8');

// Mirrors the official frame > workspace > animated aside > #app-shell-sidebar hierarchy.
const fixture = (expanded = false) => `<!doctype html><html data-theme="light"><head>
<meta name="viewport" content="width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=1,user-scalable=no,interactive-widget=resizes-content">
<style>
  [data-app-shell-frame]{display:flex;flex-direction:column;position:relative}
  [data-app-shell-workspace-row]{position:relative;display:flex;flex:1;isolation:isolate}
  .app-shell-left-panel{display:flex;flex:none}
  [data-app-shell-main-surface]{display:flex;min-width:0;flex:1;flex-direction:column;justify-content:space-between;position:relative}
  [data-composer-footer-responsive]{display:flex}
  [data-composer-footer-responsive] button{flex:none;width:110px}
  [role=menu]{position:fixed;z-index:1000;top:56px;left:8px;width:480px;height:620px;background:#eee}
  pre{white-space:pre}
  .fixture-closed{display:none}
</style><style>${css}</style></head><body>
<div id="root"><div data-app-shell-frame style="--codex-window-zoom:.8; zoom:.8">
  <header data-app-shell-titlebar><button id="drawer-toggle" data-app-shell-sidebar-trigger aria-controls="app-shell-sidebar" aria-expanded="${expanded}">Navigation</button></header>
  <div data-app-shell-workspace-row>
    <aside class="app-shell-left-panel ${expanded ? '' : 'fixture-closed'}" style="width:300px">
      <div><div style="width:300px; min-width:300px">
        <div id="app-shell-sidebar"><nav data-sidebar-navigation-root>
          <button id="new">New chat</button>
          <div data-app-action-sidebar-thread-id="123"><button id="thread">Open thread</button>
          <button id="thread-menu" aria-haspopup="menu">Thread options</button></div>
        </nav></div>
      </div></div><div><button id="desktop-resizer">Resize</button></div>
    </aside>
    <main data-app-shell-main-surface>
      <div data-markdown-text-style="assistant-message"><pre>${'wide-code-'.repeat(90)}</pre></div>
      <div data-composer-input>
        <div contenteditable="true" id="input">type here</div>
        <div data-composer-footer-responsive>
          <button>Attach</button><button>Choose model</button><button>Tools</button><button data-testid="send-button">Send</button>
        </div>
      </div>
    </main>
  </div>
</div></div>
<script>
const toggle=document.querySelector('#drawer-toggle');
const aside=document.querySelector('aside');
toggle.onclick=()=>{const open=toggle.getAttribute('aria-expanded')!=='true';toggle.setAttribute('aria-expanded',open);aside.classList.toggle('fixture-closed',!open)};
document.querySelector('#thread').onclick=()=>{document.body.dataset.destination='thread'};
document.querySelector('#new').onclick=(event)=>{
 event.preventDefault();
 history.pushState({key:'new-draft'}, '');
 document.body.dataset.destination='new';
};
document.querySelector('#thread-menu').onclick=()=>{
 const menu=Object.assign(document.createElement('div'),{id:'menu',tabIndex:-1});
 menu.setAttribute('role','menu'); menu.textContent='Thread options';
 menu.style.setProperty('--radix-popper-available-height','215px');
 menu.addEventListener('keydown',event=>{if(event.key==='Escape') menu.remove()});
 document.body.append(menu); menu.focus();
};
</script><script>${script}</script></body></html>`;

async function pageFor(t, expanded, viewport = { width: 360, height: 780 }) {
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  await page.setContent(fixture(expanded));
  return page;
}

async function drawerState(page, open) {
  await page.waitForFunction((open) =>
    document.querySelector('[data-app-shell-frame]').hasAttribute('data-codex-mobile-drawer-open') === open &&
    document.querySelector('#drawer-toggle').getAttribute('aria-expanded') === String(open),
  open);
}

test('compact drawer does not displace the composer, and its scrim is below the drawer', async (t) => {
  const page = await pageFor(t, true);
  await drawerState(page, false);
  const before = await page.locator('main').boundingBox();
  assert.equal(before.width, 360);
  assert.equal(await page.locator('#codex-mobile-drawer-backdrop').count(), 0);
  await page.locator('#drawer-toggle').click();
  await drawerState(page, true);
  const after = await page.locator('main').boundingBox();
  assert.equal(after.width, before.width);
  assert.equal(await page.locator('#desktop-resizer').isVisible(), false);
  await page.locator('#new').click();
  await drawerState(page, false);
  assert.equal(await page.locator('body').getAttribute('data-destination'), 'new');
  await page.locator('#drawer-toggle').click();
  await drawerState(page, true);
  await page.locator('#thread').click();
  await drawerState(page, false);
  assert.equal(await page.locator('body').getAttribute('data-destination'), 'thread');
  await page.locator('#drawer-toggle').click();
  await drawerState(page, true);
  await page.mouse.click(350, 300);
  await drawerState(page, false);
});

test('first open works and Back dismisses a menu before closing the drawer', async (t) => {
  const page = await pageFor(t, false);
  await page.locator('#drawer-toggle').click();
  await drawerState(page, true);
  await page.locator('#thread-menu').click();
  await page.locator('#menu').waitFor();
  const menu = await page.locator('#menu').boundingBox();
  assert.ok(menu.width <= 344 && menu.height <= 215);
  assert.equal(await page.evaluate(() => window.__codexHandleBack()), true);
  assert.equal(await page.locator('#menu').count(), 0);
  await drawerState(page, true);
  assert.equal(await page.evaluate(() => window.__codexHandleBack()), true);
  await drawerState(page, false);
  assert.equal(await page.evaluate(() => window.__codexHandleBack()), false);
});

test('a full-page route loader reports a stall and then recovery', async (t) => {
  const page = await pageFor(t, false);
  await page.clock.install();
  await page.evaluate(() => {
    window.rendererStatuses = [];
    window.CodexAndroid = { reportRendererStatus: stage => rendererStatuses.push(stage) };
    const loader = document.createElement('div');
    loader.id = 'route-loader';
    loader.setAttribute('role', 'presentation');
    loader.style.cssText = 'position:fixed;inset:0';
    loader.innerHTML = '<div class="delayedBlossom-fixture"></div>';
    document.body.append(loader);
  });
  await page.clock.runFor(100);
  await page.clock.fastForward(25000);
  assert.deepEqual(await page.evaluate(() => rendererStatuses), ['route-stalled']);
  await page.locator('#route-loader').evaluate(el => el.remove());
  await page.clock.runFor(100);
  assert.deepEqual(await page.evaluate(() => rendererStatuses), ['route-stalled', 'route-recovered']);
});

test('short viewport leaves send visible and wide layout keeps the native side column', async (t) => {
  const page = await pageFor(t, false);
  await page.locator('#input').focus();
  await page.setViewportSize({ width: 360, height: 365 });
  await page.waitForFunction(() =>
    parseFloat(document.documentElement.style.getPropertyValue('--codex-android-viewport-height')) <= 365);
  const send = await page.getByTestId('send-button').boundingBox();
  assert.ok(send.x >= 0 && send.x + send.width <= 360 && send.y + send.height <= 365);
  assert.equal(await page.locator('[data-app-shell-frame]').evaluate((el) => getComputedStyle(el).zoom), '1');
  const pre = await page.locator('pre').evaluate((el) => ({ width: el.clientWidth, content: el.scrollWidth }));
  assert.ok(pre.width <= 360 && pre.content > pre.width);
  await page.setViewportSize({ width: 844, height: 390 });
  assert.equal((await page.locator('main').boundingBox()).width, 844);
  await page.setViewportSize({ width: 1100, height: 810 });
  await page.locator('#drawer-toggle').click();
  const docked = await page.locator('main').boundingBox();
  assert.equal(docked.width, 800);
  assert.equal(await page.locator('#codex-mobile-drawer-backdrop').count(), 0);
});

test('larger fonts and dark RTL do not make the phone navigation inaccessible', async (t) => {
  const page = await pageFor(t, false);
  await page.evaluate(() => {
    const root = document.documentElement;
    root.setAttribute('dir', 'rtl');
    root.dataset.theme = 'dark';
    root.style.fontSize = '22px';
  });
  await page.locator('#drawer-toggle').click();
  await drawerState(page, true);
  const aside = await page.locator('aside').boundingBox();
  assert.ok(aside.x > 30 && aside.x + aside.width <= 361);
  assert.equal(await page.locator('aside').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(13, 13, 15)');
  await page.locator('#thread').click();
  await drawerState(page, false);
  assert.equal(await page.locator('html').evaluate((el) => getComputedStyle(el).fontSize), '22px');
});
