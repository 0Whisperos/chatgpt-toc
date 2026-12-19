import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { conversation, fixtureHTML } from './fixture.mjs';

const playwright = process.env.TOC_PLAYWRIGHT_PATH
  ? await import(pathToFileURL(process.env.TOC_PLAYWRIGHT_PATH).href) : await import('playwright');
const executablePath = process.env.TOC_CHROME_PATH || (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined);
const assets = { '/bridge.js': await readFile('dist/bridge.js'), '/content.js': await readFile('dist/content.js') };
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (assets[url.pathname]) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(assets[url.pathname]); return; }
  if (url.pathname.startsWith('/backend-api/conversation/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(url.searchParams.has('invalid') ? { changed_schema: true } : conversation(url.pathname.split('/').at(-1), Number(url.searchParams.get('count') || 300))));
    return;
  }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });res.end(fixtureHTML);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
process.stdout.write(`Local fixture: ${base}\nLaunching isolated headless Chrome…\n`);
await mkdir('artifacts', { recursive: true });
const browser = await playwright.chromium.launch({ executablePath, headless: true, timeout: 20_000 });
process.stdout.write('Chrome ready.\n');
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
const page = await context.newPage();
page.setDefaultTimeout(10_000);
const errors = [];
page.on('pageerror', error => errors.push(String(error)));
const host = page.locator('#chatgpt-toc-extension');
const status = host.locator('.status');
const results = [];
async function test(name, fn) {
  await fn(); results.push({ name, passed: true }); process.stdout.write(`PASS ${name}\n`);
}
async function textIncludes(locator, text, timeout = 10_000) {
  await locator.filter({ hasText: text }).waitFor({ state: 'visible', timeout });
}
async function open() {
  await host.locator('.handle').focus();
  await host.locator('.handle').press('Enter');
  await host.locator('.panel').waitFor({ state: 'visible' });
}
async function go(path) { await page.goto(base + path); await host.waitFor({ state: 'attached' }); await open(); }
async function jump(id) {
  // Selecting an item programmatically on this local harness avoids scrolling the
  // ChatGPT fixture while exposing a distant virtualized row through the UI.
  await page.evaluate(id => {
    const root=document.querySelector('#chatgpt-toc-extension').shadowRoot;
    const count=Number(root.querySelector('header span').textContent.match(/\d+/)[0]);
    const order=Number(id.split('-').at(-1));
    root.querySelector('.list').scrollTop=Math.min(count-1,order)*38;
  }, id);
  await host.locator(`.row[data-message-id="${id}"]`).click();
  await textIncludes(status, '已定位', 15_000);
  const result = await page.evaluate(id => {
    const e=document.querySelector(`[data-chatgpt-search-message-ids="${id}"], [data-message-id="${id}"]`);
    const s=document.querySelector('#active-main .thread-scroll-container');
    return e && { top:e.getBoundingClientRect().top-s.getBoundingClientRect().top, bottom:e.getBoundingClientRect().bottom-s.getBoundingClientRect().top, height:s.clientHeight, atBottom:s.scrollTop+s.clientHeight>=s.scrollHeight-2 };
  }, id);
  assert.ok(result && result.bottom > 0 && result.top < result.height, `target visible: ${id} ${JSON.stringify(result)}`);
  assert.ok(Math.abs(result.top - 84) < 18 || result.top >= 0 && (result.top < 180 || result.atBottom), `target aligned: ${JSON.stringify(result)}`);
}

try {
  await test('300 提问完整分支目录、隐藏会话隔离、虚拟化行数', async () => {
    await go('/c/test-a?count=300');
    await textIncludes(status, '完整加载');
    assert.match(await host.locator('header').textContent(), /300/);
    assert.ok(await host.locator('.row').count() <= 21);
    assert.ok(!(await host.textContent()).includes('其他会话的秘密提问'));
    assert.ok(!(await host.textContent()).includes('不应出现的旧分支'));
  });
  await test('虚拟化首、中、末消息跳转与精确定位', async () => {
    for (const i of [0, 149, 299, 80]) await jump(`test-a-u-${i}`);
  });
  await test('回答区域阅读仍高亮所属提问', async () => {
    await page.evaluate(() => window.fixture.scrollAnswer(80));
    await page.waitForTimeout(350);
    await host.locator('.row[data-message-id="test-a-u-80"][aria-current="location"]').waitFor();
  });
  await test('相同提问保留两个条目、目录文本不执行 HTML', async () => {
    await jump('test-a-u-3');
    assert.equal(await host.locator('.row').filter({ hasText: '重复的问题' }).count(), 2);
    await jump('test-a-u-11');
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal(await host.locator('.row img').count(), 0);
  });
  await test('深色主题、窄窗口及折叠展开', async () => {
    await jump('test-a-u-149');
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.waitForTimeout(100);
    assert.equal(await host.getAttribute('data-theme'), 'dark');
    await page.screenshot({ path: 'artifacts/dark.png' });
    await host.locator('.close').click();
    await host.locator('.panel').waitFor({ state: 'hidden' });
    await open();
    await page.setViewportSize({ width: 540, height: 820 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: 'artifacts/narrow.png' });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await jump('test-a-u-149');
    await page.screenshot({ path: 'artifacts/preview.png' });
  });
  await test('新提问自动加入与 SPA 会话切换', async () => {
    await page.evaluate(() => window.fixture.append());
    await page.waitForTimeout(400);
    assert.match(await host.locator('header').textContent(), /301/);
    await page.evaluate(() => window.fixture.appendAlone());
    await page.waitForTimeout(400);
    assert.match(await host.locator('header').textContent(), /302/);
    await textIncludes(status, '完整加载');
    await page.evaluate(() => window.fixture.navigate('test-b', 3));
    await page.waitForTimeout(800);
    await textIncludes(status, '完整加载');
    assert.match(await host.locator('header').textContent(), /3 次/);
    assert.equal(await host.locator('.row[data-message-id^="test-a"]').count(), 0);
  });
  await test('新会话数据先于 DOM 到达时，不混入旧会话提问', async () => {
    await page.evaluate(() => { void window.fixture.navigateDelayed('test-delayed', 4); });
    await page.waitForTimeout(400);
    assert.match(await host.locator('header').textContent(), /4 次/);
    assert.equal(await host.locator('.row[data-message-id^="test-b"]').count(), 0);
    await page.waitForTimeout(1000);
    await textIncludes(status, '完整加载');
    assert.match(await host.locator('header').textContent(), /4 次/);
  });
  await test('跳转后新提问将正文带到底部，上一跳不再拉回旧位置', async () => {
    await go('/c/test-new-bottom?count=70');
    await textIncludes(status, '当前分支目录已完整加载');
    await jump('test-new-bottom-u-20');
    await page.evaluate(() => {
      const scroller = document.querySelector('#active-main .thread-scroll-container');
      window.fixture.append();
      window.bottomGaps = [];
      const recordGap = () => window.bottomGaps.push(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
      recordGap();
      scroller.addEventListener('scroll', recordGap);
    });
    assert.equal(await page.locator('[data-chatgpt-search-message-ids="test-new-bottom-u-20"]').count(), 0);
    await textIncludes(host.locator('header'), '71 次');
    // A guard still following the old bubble would start seeking it again after 480 ms.
    await page.waitForTimeout(900);
    const gaps = await page.evaluate(() => window.bottomGaps);
    assert.ok(gaps.every(gap => Math.abs(gap) <= 2), 'unexpected movement away from bottom: ' + gaps);
  });
  await test('同一会话切换分支时，新快照先到也不混入仍在页面上的旧后缀', async () => {
    await go('/c/test-branch?count=6&virtual=0');
    await textIncludes(status, '当前分支目录已完整加载');
    const branch = conversation('test-branch', 6);
    branch.current_node = 'obsolete';
    branch.mapping.obsolete.message.id = 'replacement-id';
    const endpoint = base + '/backend-api/conversation/test-branch?edited=1';
    await page.route(endpoint, route => route.fulfill({ json: branch }), { times: 1 });
    await page.evaluate(async url => { await (await fetch(url)).json(); }, endpoint);
    const rowIds = () => host.locator('.row').evaluateAll(rows => rows.map(row => row.dataset.messageId));
    await textIncludes(host.locator('header'), '2 次');
    assert.equal(await page.locator('[data-chatgpt-search-message-ids="test-branch-u-5"]').count(), 1);
    assert.deepEqual(await rowIds(), ['test-branch-u-0', 'replacement-id']);
    await page.evaluate(() => window.fixture.replaceBranch());
    // The DOM label differs from the snapshot, so this proves it was reconciled.
    await textIncludes(host.locator('.row[data-message-id="replacement-id"]'), '002 ·');
    assert.deepEqual(await rowIds(), ['test-branch-u-0', 'replacement-id']);
    await textIncludes(status, '当前分支目录已完整加载');
  });
  await test('旧版 DOM 与 XHR JSON 适配', async () => {
    await go('/c/test-old?count=30&old=1&xhr=1');
    await textIncludes(status, '完整加载');
    assert.match(await host.locator('header').textContent(), /30/);
    await jump('test-old-u-0');
    await jump('test-old-u-20');
  });
  await test('编辑产生新分支时，立即移除旧提问后缀', async () => {
    await go('/c/test-edit?count=6&virtual=0');
    await textIncludes(status, '完整加载');
    await page.evaluate(() => window.fixture.replaceBranch());
    await page.waitForTimeout(400);
    await textIncludes(status, '尚未完整加载');
    assert.match(await host.locator('header').textContent(), /2 次/);
    assert.equal(await host.locator('.row[data-message-id="test-edit-u-2"]').count(), 0);
    assert.equal(await host.locator('.row[data-message-id="replacement-id"]').count(), 1);
  });
  await test('接口格式变化时保持部分目录，扫描可补全并恢复锚点', async () => {
    await go('/c/test-scan?count=32&data=0&proof=1');
    await textIncludes(status, '尚未完整加载');
    await page.evaluate(() => window.fixture.scroll(15));
    await page.waitForTimeout(400);
    const initial = await page.evaluate(() => window.fixture.state.scrollTop);
    await host.locator('.action').filter({ hasText: '滚动扫描' }).click();
    await textIncludes(status, '已完整扫描', 20_000);
    assert.match(await host.locator('header').textContent(), /32/);
    const restored = await page.evaluate(() => window.fixture.state.scrollTop);
    assert.ok(Math.abs(initial - restored) < 8, `restore ${initial} -> ${restored}`);
  });
  await test('无明确历史起点时不误报完整', async () => {
    await go('/c/test-unproven?count=8&data=0');
    await host.locator('.action').filter({ hasText: '滚动扫描' }).click();
    await textIncludes(status, '无法确认历史起点', 10_000);
    assert.ok(await host.locator('.action').filter({ hasText: '滚动扫描' }).isVisible());
  });
  await test('扫描取消保留目录，主动滚轮终止定位', async () => {
    await go('/c/test-cancel?count=300&data=0');
    await host.locator('.action').filter({ hasText: '滚动扫描' }).click();
    await host.locator('.action').filter({ hasText: /^取消$/ }).click();
    await textIncludes(status, '已取消');
    assert.ok(Number((await host.locator('header').textContent()).match(/\d+/)[0]) > 0);
    await go('/c/test-wheel?count=300');
    await page.evaluate(() => window.fixture.removeAll());
    await page.evaluate(() => {
      const root=document.querySelector('#chatgpt-toc-extension').shadowRoot;
      root.querySelector('.list').scrollTop=149*38;
    });
    await host.locator('.row[data-message-id="test-wheel-u-149"]').click();
    await page.mouse.move(650, 400); await page.mouse.wheel(0, 300);
    await page.mouse.move(1420, 480); await open();
    await textIncludes(status, '已取消');
  });
  await test('跳转等待五秒后释放任务并提供重试', async () => {
    await go('/c/test-timeout?count=300');
    await page.evaluate(() => window.fixture.removeAll());
    await page.clock.install();
    await page.evaluate(() => {
      const root=document.querySelector('#chatgpt-toc-extension').shadowRoot;
      root.querySelector('.list').scrollTop=149*38;
    });
    await host.locator('.row[data-message-id="test-timeout-u-149"]').click();
    await page.clock.fastForward(5_100);
    await textIncludes(status, '超时');
    await host.locator('.action').filter({ hasText: '重试跳转' }).waitFor({ state: 'visible' });
    await page.clock.resume();
  });
  await test('按住第二条同名提问时刷新目录，松开后仍跳到该条', async () => {
    await go('/c/test-duplicate?count=14');
    await page.evaluate(() => { window.fixture.expandAnswer(13, 2200); window.fixture.scroll(11); });
    const row = host.getByRole('button', { name: '第 14 次提问：继续讲解', exact: true }).and(host.locator('.row'));
    await row.hover();
    await page.mouse.down();
    // A streaming answer changes between pointerdown and click.
    await page.evaluate(() => document.querySelector('#active-main .assistant p').append('…'));
    await page.waitForTimeout(250);
    await page.mouse.up();
    await row.and(host.locator('[aria-current="location"]')).waitFor({timeout: 3500});
    const top = await page.locator('[data-chatgpt-search-message-ids="test-duplicate-u-13"]').evaluate(el => el.getBoundingClientRect().top - el.closest('.thread-scroll-container').getBoundingClientRect().top);
    assert.ok(Math.abs(top - 84) < 3, 'land on the second duplicate');
  });
  await test('长回答在跳转后展开，仍分别对齐两条同名提问', async () => {
    await go('/c/test-reflow?count=14');
    await page.evaluate(() => { window.fixture.expandAnswer(13, 2200); window.fixture.scroll(11); });
    await host.locator('.row[data-message-id="test-reflow-u-11"][aria-current="location"]').waitFor();
    await page.evaluate(() => {
      const scroller = document.querySelector('.thread-scroll-container');
      scroller.addEventListener('scroll', () => setTimeout(() => window.fixture.expandAnswer(12, 4000), 250), {once:true});
    });
    await host.locator('.row[data-message-id="test-reflow-u-13"]').click();
    await page.waitForFunction(() => document.querySelector('[data-chatgpt-search-message-ids="test-reflow-u-12"]')?.closest('.turn').offsetHeight > 4000);
    await page.waitForFunction(() => {
      const e = document.querySelector('[data-chatgpt-search-message-ids="test-reflow-u-13"]');
      return e && Math.abs(e.getBoundingClientRect().top - e.closest('.thread-scroll-container').getBoundingClientRect().top - 84) < 3;
    }, null, {timeout:3500});
    await host.locator('.row[data-message-id="test-reflow-u-13"][aria-current="location"]').waitFor();
    await jump('test-reflow-u-12');
  });
  await test('从第十条单击末条，跨多轮展开和气泡卸载仍对齐正确 ID', async () => {
    await go('/c/test-remount?count=14');
    await page.evaluate(() => window.fixture.expandAnswer(13, 2200));
    await jump('test-remount-u-9');
    await page.evaluate(() => {
      const scroller = document.querySelector('.thread-scroll-container');
      scroller.addEventListener('scroll', () => {
        setTimeout(() => window.fixture.expandAnswer(11, 400), 250);
        setTimeout(() => window.fixture.expandAnswer(12, 750), 750);
        setTimeout(() => {
          // Only the wrapper with the correct ID remains until the next render.
          scroller.querySelector('[data-chatgpt-search-message-ids="test-remount-u-13"]')?.replaceChildren();
        }, 900);
        setTimeout(() => {
          window.fixture.expandAnswer(12, 1600);
          window.fixture.finishedReflow = true;
        }, 1800);
      }, { once: true });
    });
    const row = host.locator('.row[data-message-id="test-remount-u-13"]');
    await row.click();
    await page.waitForFunction(() => window.fixture.finishedReflow);
    await textIncludes(status, '已定位', 5000);
    assert.equal(await row.getAttribute('aria-current'), 'location');
    const offset = await page.locator('[data-chatgpt-search-message-ids="test-remount-u-13"] .bubble')
      .evaluate(el => el.getBoundingClientRect().top - el.closest('.thread-scroll-container').getBoundingClientRect().top);
    assert.ok(Math.abs(offset - 84) <= 6, `final prompt offset: ${offset}`);
    await jump('test-remount-u-12');
    await jump('test-remount-u-13');
  });
  await test('末条继续讲解遇到反复回滚时停止纠正并释放页面', async () => {
    await go('/c/test-loop?count=14');
    await page.evaluate(() => { window.fixture.expandAnswer(13, 2200); window.fixture.scroll(11); });
    await host.locator('.row[data-message-id="test-loop-u-11"][aria-current="location"]').waitFor();
    await page.evaluate(() => {
      const scroller = document.querySelector('.thread-scroll-container');
      const start = scroller.scrollTop;
      window.corrections = 0;
      function counterScroll() {
        if (Math.abs(scroller.scrollTop - start) < 2) return;
        window.corrections++;
        scroller.scrollTop = start;
      }
      scroller.addEventListener('scroll', counterScroll);
      window.releaseHostScroll = () => scroller.removeEventListener('scroll', counterScroll);
    });
    await host.locator('.row[aria-label="第 14 次提问：继续讲解"]').click();
    await textIncludes(status, '已停止自动滚动', 2500);
    assert.equal(await page.evaluate(() => window.corrections), 2);
    await page.evaluate(() => { window.releaseHostScroll(); window.fixture.scroll(7); });
    const position = await page.evaluate(() => window.fixture.state.scrollTop);
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.fixture.state.scrollTop), position);
    await jump('test-loop-u-13');
  });
  assert.deepEqual(errors, [], 'no browser exceptions');
  await writeFile('artifacts/e2e-results.json', JSON.stringify({ browser: await browser.version(), results, errors }, null, 2));
  await rm('artifacts/failure.png', { force: true });
  process.stdout.write(`\n${results.length} browser scenarios passed.\n`);
} catch (error) {
  await page.screenshot({ path: 'artifacts/failure.png' }).catch(() => {});
  await writeFile('artifacts/e2e-results.json', JSON.stringify({ results, errors, failure: String(error) }, null, 2));
  throw error;
} finally {
  await browser.close();
  server.close();
}
