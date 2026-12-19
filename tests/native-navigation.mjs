// Run after building dist. Chrome uses a temporary profile and all page requests are mocked.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prompt } from './fixture.mjs';

const pw = process.env.TOC_PLAYWRIGHT_PATH
  ? await import(pathToFileURL(process.env.TOC_PLAYWRIGHT_PATH).href) : await import('playwright');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const origin = 'https://chatgpt.com';
const id = '1191e589-c968-47cf-8943-69ca6c601bd0';
const project = '/g/g-p-example/c/' + id;
const api = '/backend-api/conversations/' + id;
const messages = Array.from({ length: 24 }, (_, i) => ({
  id: i === 0 ? 'legacy-prompt' : '64caf3fe-4aa2-4e6f-b480-' + String(i + 1).padStart(12, '0'),
  author: { role: 'user' }, content: { parts: [prompt(i)] },
}));
const browser = await pw.chromium.launch({
  executablePath: process.env.TOC_CHROME_PATH || (existsSync(chrome) ? chrome : undefined),
  headless: true, timeout: 20_000, ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--disable-component-update'],
});
try {
  const cdp = await browser.newBrowserCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: resolve('dist'), enableInIncognito: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
  const errors = [];
  let documents = 0;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === project) {
      documents++;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <style>
          .thread-scroll-container { overflow-y:auto; overflow-anchor:none; height:720px; position:relative }
          article { box-sizing:border-box; height:400px; padding-top:24px }
        </style><main></main>` });
    }
    if (url.pathname === api) {
      const partial = url.searchParams.has('message');
      return route.fulfill({ json: {
        conversation_id: id, current_node: messages.at(-1).id,
        messages: partial ? messages.slice(4, 9) : messages,
        page_info: { has_next_page: partial, has_previous_page: partial },
      } });
    }
    return route.fulfill({ status: 204 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto(origin + project + '?model=gpt-5&keep=abc#notes');
  const host = page.locator('#chatgpt-toc-extension');
  await host.waitFor({ state: 'attached' });
  // The simulated router records popstate immediately. Tests explicitly release the
  // new virtual window so that stale and slow mounts are deterministic.
  await page.evaluate(async ({ messages, api }) => {
    const sim = window.sim = { routes: [], scrolls: [], statuses: [] };
    const status = document.querySelector('#chatgpt-toc-extension').shadowRoot.querySelector('.status');
    new MutationObserver(() => sim.statuses.push(status.textContent)).observe(status, { childList: true });
    addEventListener('popstate', () => sim.routes.push(location.href));
    const turn = i => {
      const article = document.createElement('article');
      article.dataset.chatgptSearchMessageIds = messages[i].id;
      const bubble = document.createElement('div');
      bubble.dataset.userMessageBubble = 'true';
      bubble.textContent = messages[i].content.parts[0];
      article.append(bubble);
      return article;
    };
    sim.mount = (first, target) => {
      const scroller = document.createElement('div');
      scroller.className = 'thread-scroll-container';
      for (let i = first; i < first + 5; i++) scroller.append(turn(i));
      document.querySelector('main').replaceChildren(scroller);
      scroller.scrollTop = (target - first) * 400 + 24 - 84;
      scroller.addEventListener('scroll', () => sim.scrolls.push(scroller.scrollTop));
      sim.scroller = scroller;
    };
    sim.offerLayout = first => {
      const scroller = sim.scroller;
      const turns = Array.from({ length: 5 }, (_, i) => turn(first + i));
      const turnKeys = messages.slice(first, first + 5).map(m => m.id);
      scroller.firstElementChild.__reactFiber$fixture = { memoizedState: { memoizedState: { current: {
        turnKeys, turnIndexByKey: new Map(turnKeys.map((key, i) => [key, i])), topOffsetsPx: [0, 400, 800, 1200, 1600],
      } } } };
      scroller.addEventListener('scroll', () => scroller.replaceChildren(...turns), { once: true });
    };
    sim.mount(19, 20);
    // A recycled preview has geometry and the target ID but its ancestor is inert.
    const preview = document.createElement('section');
    preview.inert = true;
    preview.style.cssText = 'position:absolute;top:1000px;left:0';
    preview.append(turn(5));
    sim.scroller.prepend(preview);
    sim.load = async () => (await fetch(api + location.search)).json();
    await sim.load();
  }, { messages, api });
  await host.locator('.handle').press('Enter');
  const title = host.locator('header span');
  await title.filter({ hasText: '24 次' }).waitFor();
  const row = i => host.locator('.row[data-message-id="' + messages[i].id + '"]');
  async function click(i) {
    await host.locator('.list').evaluate((list, i) => { list.scrollTop = Math.max(i - 3, 0) * 38; }, i);
    await row(i).click();
  }
  async function expectRoute(i, count) {
    await page.waitForFunction(n => window.sim.routes.length >= n, count);
    const routes = await page.evaluate(() => window.sim.routes);
    assert.equal(routes.length, count);
    const url = new URL(routes.at(-1));
    assert.equal(url.pathname, project);
    assert.equal(url.hash, '#notes');
    assert.equal(url.searchParams.get('model'), 'gpt-5');
    assert.equal(url.searchParams.get('keep'), 'abc');
    assert.deepEqual(url.searchParams.getAll('message'), [messages[i].id]);
    assert.equal(documents, 1, 'same-document navigation');
  }
  async function expectArrival(i) {
    await page.waitForFunction(() => window.sim.statuses.some(text => text.includes('已定位')));
    await row(i).and(host.locator('[aria-current="location"]')).waitFor();
    const offset = await page.evaluate(id => {
      const scroller = window.sim.scroller;
      const bubble = scroller.querySelector('article[data-chatgpt-search-message-ids="' + id + '"] > div');
      return bubble.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    }, messages[i].id);
    assert.ok(Math.abs(offset - 84) <= 6, 'target aligned, offset ' + offset);
  }

  const initialHistoryLength = await page.evaluate(() => { window.sim.scrolls = []; return history.length; });
  await click(5);
  await expectRoute(5, 1);
  assert.equal(await page.evaluate(() => history.length), initialHistoryLength + 1);
  await page.evaluate(() => window.sim.load());
  await page.waitForTimeout(450);
  assert.deepEqual(await page.evaluate(() => window.sim.scrolls), [], 'no probing while waiting for the host');
  assert.match(await title.textContent(), /24 次/, 'a partial response must preserve the complete index');
  assert.equal(await host.locator('.action').filter({ hasText: '加载完整目录' }).isVisible(), false);
  await page.evaluate(() => window.sim.mount(4, 5));
  await expectArrival(5);
  console.log('PASS project route, inert duplicate, delayed replacement and partial snapshot');

  await click(6);
  await row(6).and(host.locator('[aria-current="location"]')).waitFor({ timeout: 700 });
  assert.ok(Math.abs(await page.evaluate(() => window.sim.scroller.scrollTop) - 740) <= 6);
  assert.equal(await page.evaluate(() => window.sim.routes.length), 1, 'mounted prompts use direct positioning');
  console.log('PASS immediate mounted selection without a second route');

  await click(11);
  await expectRoute(11, 2);
  await page.evaluate(() => { window.sim.statuses = []; });
  await click(12);
  await expectRoute(12, 3);
  await page.evaluate(() => window.sim.mount(7, 10)); // Stale window contains 11 but not 12.
  await page.waitForTimeout(450);
  assert.equal(await page.evaluate(() => window.sim.scroller.scrollTop), 1140, 'stale target does not pull the page back');
  assert.equal(await page.evaluate(() => window.sim.statuses.some(text => text.includes('已定位'))), false);
  await page.evaluate(() => window.sim.mount(10, 12));
  await expectArrival(12);
  console.log('PASS only the latest click completes');

  await page.evaluate(() => { window.sim.statuses = []; });
  await click(17);
  await expectRoute(17, 4);
  await page.mouse.move(600, 350);
  await page.mouse.wheel(0, 160);
  await page.waitForFunction(() => window.sim.statuses.some(text => text.includes('已取消')));
  await page.waitForFunction(() => window.sim.scroller.scrollTop > 740);
  const afterWheel = await page.evaluate(() => window.sim.scroller.scrollTop);
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.sim.scroller.scrollTop), afterWheel);
  assert.equal(await page.evaluate(() => window.sim.statuses.some(text => text.includes('已定位'))), false);
  console.log('PASS user wheel cancels pending navigation without restoring the old position');

  const beforeJump = page.url();
  await page.evaluate(() => { window.sim.statuses = []; });
  await click(19);
  await expectRoute(19, 5);
  // Only real browser traversal produces a trusted popstate. The extension's
  // own synthetic event must not cancel the new job.
  await host.locator('.action').filter({ hasText: /^取消$/ }).waitFor();
  await page.goBack();
  await page.waitForURL(beforeJump);
  await page.waitForFunction(() => window.sim.statuses.some(text => text.includes('已取消')));
  await page.evaluate(() => window.sim.mount(17, 19)); // A delayed result for the abandoned route.
  await page.waitForTimeout(650);
  assert.equal(page.url(), beforeJump);
  assert.equal(await page.evaluate(() => window.sim.statuses.some(text => text.includes('已定位'))), false);
  assert.equal(await host.locator('.action').filter({ hasText: /^取消$/ }).isVisible(), false);
  console.log('PASS same-path browser back cancels the pending route and ignores late arrivals');

  for (const i of [23, 0]) {
    await click(i);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.sim.routes.length), 6);
  }
  console.log('PASS known last prompt and non-UUID IDs do not invoke the native router');

  await page.evaluate(() => { window.sim.statuses = []; window.sim.offerLayout(3); });
  await click(5);
  await expectArrival(5);
  assert.equal(await page.evaluate(() => window.sim.routes.length), 6);
  assert.equal(page.url(), beforeJump);
  console.log('PASS a measured virtual position skips the router even for a UUID');

  await page.evaluate(() => { window.sim.statuses = []; });
  await click(15);
  await expectRoute(15, 7);
  await page.evaluate(() => {
    const sim = window.sim;
    sim.mount(12, 13);
    sim.scroller.firstElementChild.setAttribute('aria-busy', 'true');
  });
  await page.waitForTimeout(900);
  assert.equal(await page.evaluate(() => window.sim.scroller.scrollTop), 340, 'no corrective scroll during loading');
  assert.equal(await page.evaluate(() => window.sim.statuses.some(s => s.includes('已定位'))), false);
  await page.evaluate(() => {
    window.sim.scrolls = [];
    window.sim.scroller.firstElementChild.removeAttribute('aria-busy');
  });
  await expectArrival(15);
  assert.deepEqual(await page.evaluate(() => window.sim.scrolls), [1140]);
  console.log('PASS one correction for a stationary offscreen prompt after the native page settles');
  assert.equal(documents, 1);

  // A fresh document starts with only the five most recent prompts. Loading
  // the index must not cause the host to render the other 101 prompts.
  const prompts = Array.from({ length: 106 }, (_, i) => ({
    id: '0e5de6cf-90f6-4d2f-9812-' + String(i + 1).padStart(12, '0'),
    author: { role: 'user' }, content: { parts: [prompt(i)] },
  }));
  const cursors = [];
  await page.route(url => url.origin === origin && [api, api + '/messages'].includes(url.pathname), route => {
    const query = new URL(route.request().url()).searchParams;
    const cursor = query.get('before');
    const target = prompts.findIndex(m => m.id === query.get('message'));
    if (target < 0) cursors.push(cursor);
    const first = target >= 0 ? Math.max(0, target - 1) : cursor === 'middle' ? 1 : cursor === 'first' ? 0 : 101;
    const size = cursor === 'middle' ? 100 : cursor === 'first' ? 1 : 5;
    return route.fulfill({ json: {
      conversation_id: id, current_node: prompts.at(-1).id, messages: prompts.slice(first, first + size),
      page_info: { has_next_page: first + size < prompts.length, has_previous_page: first > 0,
        start_cursor: first === 101 ? 'middle' : 'first' },
    } });
  });
  await page.goto(origin + project);
  await host.waitFor({ state: 'attached' });
  await page.evaluate(async api => {
    const scroller = document.createElement('div');
    scroller.className = 'thread-scroll-container';
    document.querySelector('main').append(scroller);
    async function renderWindow() {
      const target = new URLSearchParams(location.search).get('message');
      const { messages } = await (await fetch(api + location.search)).json();
      scroller.replaceChildren(...messages.map(message => {
        const turn = document.createElement('article');
        turn.dataset.chatgptSearchMessageIds = message.id;
        const bubble = document.createElement('div');
        bubble.dataset.userMessageBubble = 'true';
        bubble.textContent = message.content.parts[0];
        turn.append(bubble);
        return turn;
      }));
      scroller.scrollTop = target ? messages.findIndex(m => m.id === target) * 400 + 24 - 84 : 740;
    }
    addEventListener('popstate', renderWindow);
    await renderWindow();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.loadScrolls = [];
    scroller.addEventListener('scroll', () => window.loadScrolls.push(scroller.scrollTop));
  }, api);
  await host.locator('.handle').press('Enter');
  await title.filter({ hasText: '5 次' }).waitFor();
  assert.deepEqual(cursors, [null]);
  await host.locator('.action').filter({ hasText: '加载完整目录' }).click();
  await title.filter({ hasText: '106 次' }).waitFor();
  assert.deepEqual(cursors, [null, 'middle', 'first']);
  assert.deepEqual(await page.evaluate(() => window.loadScrolls), []);
  assert.equal(await page.locator('.thread-scroll-container').evaluate(el => el.scrollTop), 740);
  assert.equal(await page.locator('article').count(), 5);
  for (const i of [29, 0]) {
    const target = prompts[i].id;
    await host.locator('.list').evaluate((list, i) => { list.scrollTop = i * 38; }, i);
    const item = host.locator('.row[data-message-id="' + target + '"]');
    assert.ok((await item.getAttribute('aria-label')).startsWith('第 ' + (i + 1) + ' 次提问'));
    await item.click();
    await host.locator('.status').filter({ hasText: '已定位' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('message'), target);
    assert.equal(await item.getAttribute('aria-current'), 'location');
    const offset = await page.locator('article[data-chatgpt-search-message-ids="' + target + '"] > div')
      .evaluate(el => el.getBoundingClientRect().top - el.closest('.thread-scroll-container').getBoundingClientRect().top);
    assert.ok(Math.abs(offset - (i === 0 ? 24 : 84)) <= 6, 'unexpected target offset ' + offset);
    assert.match(await title.textContent(), /106 次/);
    assert.equal(documents, 2, 'neither jump should reload the document');
  }
  console.log('PASS 5 + 100 + 1 prompts, zero scrolls during backfill and same-page routing to prompts 30 and 1');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
