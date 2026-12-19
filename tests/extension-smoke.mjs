import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { fixtureHTML, conversation } from './fixture.mjs';
const pw=process.env.TOC_PLAYWRIGHT_PATH
 ? await import(pathToFileURL(process.env.TOC_PLAYWRIGHT_PATH).href) : await import('playwright');
const browser=await pw.chromium.launch({
  executablePath:process.env.TOC_CHROME_PATH || (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
  headless:true, timeout:20_000,
  args:['--enable-unsafe-extension-debugging'], ignoreDefaultArgs:['--disable-extensions'],
});
try {
 const historyRequests = [];
 let repeatCursor = true;
 let holdFirst = null;
 const cdp=await browser.newBrowserCDPSession();
 const extension=await cdp.send('Extensions.loadUnpacked',{path:resolve('dist'),enableInIncognito:true});
 console.log('Loaded MV3 extension in a temporary Chrome profile:',extension.id);
 // All requests are fulfilled locally. No ChatGPT login, cookies or user profile.
 const context=await browser.newContext({viewport:{width:1440,height:960}});
 await context.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if (/^\/backend-api\/conversations?\/paged(?:\/messages)?$/.test(url.pathname)) {
     const cursor = url.searchParams.get('before');
     historyRequests.push(cursor);
     if (cursor === 'first' && holdFirst) await holdFirst;
     const start = cursor === 'middle' ? 100 : cursor === 'first' ? 0 : 200;
     const data = conversation('paged', 300);
     const messages = Object.values(data.mapping).filter(n => /^paged-[ua]-/.test(n.id)).slice(start*2, (start+100)*2).map(n=>n.message);
     const page_info = { has_next_page: !!cursor, has_previous_page: start > 0, start_cursor: start === 200 || repeatCursor ? 'middle' : 'first' };
     await route.fulfill({json: {conversation_id:'paged', messages, page_info}});
   }
   else if(url.pathname.startsWith('/backend-api/conversation/')) await route.fulfill({contentType:'application/json',body:JSON.stringify(conversation(url.pathname.split('/').at(-1),300))});
   else if(url.pathname.startsWith('/c/')) await route.fulfill({contentType:'text/html; charset=utf-8',body:fixtureHTML.replace('<script src="/bridge.js"></script><script src="/content.js"></script>','')});
   else await route.fulfill({status:204,body:''});
 });
 const page=await context.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto('https://chatgpt.com/c/mv3-test');
 const host=page.locator('#chatgpt-toc-extension');
 await host.waitFor({state:'attached',timeout:10_000});
 await host.locator('.handle').focus();await host.locator('.handle').press('Enter');
 await host.locator('.status').filter({hasText:'完整加载'}).waitFor({state:'visible',timeout:10_000});
 assert.match(await host.locator('header').textContent(),/300/);
 // Verify the application still received its fetch response unchanged.
 assert.equal(await page.evaluate(async()=>{const r=await fetch('/backend-api/conversation/mv3-test');return (await r.json()).current_node}),'mv3-test-a-299');
 await page.waitForTimeout(200);
 await host.locator('.close').click();
 await page.waitForTimeout(150);
 await page.reload();
 await host.locator('.shell.closed').waitFor({state:'attached',timeout:10_000});
 await host.locator('.handle').click();
 await host.locator('.panel').waitFor({state:'visible'});
 await page.keyboard.press('End');
 await host.locator('.row[data-message-id="mv3-test-u-299"]').waitFor();
 await page.goto('https://chatgpt.com/c/paged?layout=1&paged=1');
 await host.locator('.handle').press('Enter');
 await host.locator('header').filter({hasText:'100 次'}).waitFor();
 assert.deepEqual(historyRequests,[null],'observing the latest page must not start requests');
 await page.evaluate(()=>{
   const scroller=document.querySelector('.thread-scroll-container');
   window.beforeLoad=scroller.scrollTop;
   window.scrollTrace=[];
   scroller.addEventListener('scroll',()=>window.scrollTrace.push(scroller.scrollTop));
   scroller.style.scrollBehavior='smooth';
 });
 await host.locator('.action').filter({hasText:'加载完整目录'}).click();
 await host.locator('.status').filter({hasText:'后台未能确认'}).waitFor();
 assert.deepEqual(historyRequests,[null,'middle'],'stop at the repeated cursor without reloading the latest page');
 assert.match(await host.locator('header').textContent(),/200 次/,'keep the verified page on a cursor error');
 assert.equal(await host.locator('.action').filter({hasText:'加载完整目录'}).isVisible(), true);
 repeatCursor=false;
 historyRequests.length=0;
 await host.locator('.action').filter({hasText:'加载完整目录'}).click();
 await host.locator('header').filter({hasText:'300 次'}).waitFor();
 assert.deepEqual(historyRequests,['middle','first'],'retry only the broken cursor and remaining history');
 assert.deepEqual(await page.evaluate(()=>window.scrollTrace),[]);
 assert.equal(await page.evaluate(()=>window.fixture.state.scrollTop===window.beforeLoad),true);
 await page.evaluate(()=>{document.querySelector('#chatgpt-toc-extension').shadowRoot.querySelector('.list').scrollTop=149*38});
 await host.locator('.row[data-message-id="paged-u-149"]').click();
 await host.locator('.status').filter({hasText:'已定位'}).waitFor();
 const trace=await page.evaluate(()=>window.scrollTrace);
 const firstTop=Array.from({length:149},(_,i)=>230+(i%7)*41).reduce((a,b)=>a+b,0)-84;
 assert.equal(trace[0],firstTop,'first movement must use the exact virtual layout offset');
 assert.ok(trace.length<=2,'only a direct jump and final bubble alignment');
 console.log('PASS 300 prompts across three pages, zero conversation scrolls during loading, '+trace.length+' during direct jump.');
 // The site's own requests can also extend a chain, but only for the expected cursor.
 await page.goto('https://chatgpt.com/c/paged?paged=1');
 await host.locator('.handle').press('Enter');
 await host.locator('header').filter({hasText:'100 次'}).waitFor();
 const fetchPage = cursor => page.evaluate(async cursor => {
   const path = '/backend-api/conversations/paged' + (cursor ? '/messages?before=' + cursor : '');
   return (await (await fetch(path)).json()).messages.length;
 }, cursor);
 assert.equal(await fetchPage('first'),200);
 assert.equal(await fetchPage('middle'),200);
 await host.locator('header').filter({hasText:'200 次'}).waitFor();
 assert.equal(await fetchPage('first'),200);
 await host.locator('header').filter({hasText:'300 次'}).waitFor();
 assert.equal(await fetchPage(null),200);
 await page.waitForTimeout(200);
 assert.match(await host.locator('header').textContent(),/300 次/,'a fresh latest page must not discard older pages');
 // Hold the oldest page in flight so the jump cannot race a fast local response.
 historyRequests.length=0;
 let releaseFirst;
 holdFirst=new Promise(resolve=>{ releaseFirst=resolve; });
 await page.goto('https://chatgpt.com/c/paged?layout=1&paged=1');
 await host.locator('.handle').press('Enter');
 await host.locator('header').filter({hasText:'100 次'}).waitFor();
 const list=host.locator('.list');
 const visibleAnchor=()=>list.evaluate(el=>{
   const top=el.getBoundingClientRect().top;
   const row=[...el.querySelectorAll('.row')].find(row=>row.getBoundingClientRect().bottom>top);
   return {id:row.dataset.messageId, offset:Math.round(row.getBoundingClientRect().top-top)};
 });
 await list.evaluate(el=>{ el.scrollTop=40*38+11; });
 await host.locator('.row[data-message-id="paged-u-240"]').waitFor();
 const anchor=await visibleAnchor();
 assert.deepEqual(anchor,{id:'paged-u-240',offset:-11});
 const pendingFirst=page.waitForRequest(req=>new URL(req.url()).searchParams.get('before')==='first');
 await host.locator('.action').filter({hasText:'加载完整目录'}).click();
 await pendingFirst;
 await host.locator('header').filter({hasText:'200 次'}).waitFor();
 assert.deepEqual(await visibleAnchor(),anchor,'prepending older entries must keep the first visible row and pixel offset');
 await host.locator('.row[data-message-id="paged-u-244"]').click();
 await host.locator('.status').filter({hasText:'已定位'}).waitFor();
 const landed=await page.evaluate(()=>window.fixture.state.scrollTop);
 const offset=await page.evaluate(()=>{
   const target=document.querySelector('[data-chatgpt-search-message-ids="paged-u-244"] [data-user-message-bubble]');
   return target.getBoundingClientRect().top-document.querySelector('.thread-scroll-container').getBoundingClientRect().top;
 });
 assert.ok(Math.abs(offset-84)<=6,'jump should settle while the final page is pending');
 releaseFirst();
 await host.locator('header').filter({hasText:'300 次'}).waitFor();
 assert.deepEqual(historyRequests,[null,'middle','first'],'jump must not cancel or restart backfill');
 assert.deepEqual(await visibleAnchor(),anchor,'final prepend keeps the clicked row in view');
 assert.equal(await page.evaluate(()=>window.fixture.state.scrollTop),landed);
 console.log('PASS passive cursor reuse, incremental progress, concurrent jump and stable directory anchor.');
 assert.deepEqual(errors,[]);
 await mkdir('artifacts',{recursive:true});
 await page.waitForTimeout(250);
 await page.screenshot({path:'artifacts/extension-mv3.png'});
 await writeFile('artifacts/extension-smoke.json',JSON.stringify({passed:true,extensionId:extension.id,browser:await browser.version(),checks:['real MV3 document_start injection','MAIN to ISOLATED snapshot bridge','original response unmodified','chrome.storage.local preference persists','keyboard virtual-list navigation','cursor retry and zero-scroll backfill','direct virtual-layout jump','passive cursor reuse','incremental backfill during jump','preserved directory row and pixel offset'],network:'all requests intercepted and fulfilled locally',errors},null,2));
 console.log('PASS actual MV3 injection, cross-world bridge, local storage and keyboard navigation.');
} finally {await browser.close()}
