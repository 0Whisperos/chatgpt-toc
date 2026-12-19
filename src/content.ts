import { collectMessages, findSurface, messageElements, viewportTop, type Surface } from './dom';
import { emptyIndex, mergeDom } from './model';
import { loadHistory } from './history';
import { Navigation } from './navigation';
import { validateIndex } from './parser';
import { Panel } from './panel';
import { conversationId, MAX_BRIDGE_SIZE, READY_EVENT, SNAPSHOT_EVENT, type ConversationIndex } from './types';

function start(): void {
  if (document.getElementById('chatgpt-toc-extension')) return;
  const panel = new Panel();
  let path = location.pathname;
  let id = conversationId(path) ?? `draft:${path}`;
  let index = emptyIndex(id);
  let surface: Surface | null = null;
  let domMessages: ReturnType<typeof collectMessages> = [];
  let mountedOwners = new Map<HTMLElement, string>();
  let mutationTimer = 0;
  let activeFrame = 0;
  let previousTop = 0;
  let surfaceObserver: MutationObserver | null = null;
  let scrollTarget: EventTarget | null = null;
  let loading: AbortController | null = null;
  let awaitingDom = false;
  let staleIds = new Set<string>();
  let receivedSnapshot = false;
  let selection: { id: string; scrollTop: number } | null = null;

  const navigation = new Navigation({
    surface: () => awaitingDom ? null : surface,
    index: () => index,
    refresh: direction => refresh(direction),
    busy: value => panel.setBusy(value),
    status: (message, retry) => panel.setStatus(message, retry),
    selected: selected => {
      const scroller = surface?.scroller;
      selection = scroller ? { id: selected, scrollTop: scroller.scrollTop } : null;
      panel.setActive(selected);
    },
    scanned: (messages, complete) => {
      // Until a scan reaches the known branch, keep its verified tail intact.
      if (!complete && index.branchId && index.messages.length) {
        const known = new Set(index.messages.map(m => m.id));
        if (!messages.some(m => known.has(m.id))) return;
      }
      const base = complete ? emptyIndex(id) : index;
      index = { ...mergeDom(base, messages, 'up'), completeness: complete ? 'complete' : 'partial' };
      panel.update(index, true);
    },
    host: panel.host,
  });
  panel.onJump = target => { void navigation.jump(target); };
  panel.onLoad = () => { void fillHistory(); };
  panel.onScan = () => { if (!loading) void navigation.scan(); };
  panel.onCancel = () => navigation.running ? navigation.cancel() : loading?.abort();
  panel.onRetry = () => navigation.retry();
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !navigation.running) loading?.abort();
  }, true);

  function cancelHistory(): void {
    loading?.abort();
    loading = null;
    panel.setLoading(false);
  }

  // Fetching the index never owns the page scroll. A jump can start,
  // finish or be cancelled without discarding the next page in flight.
  async function fillHistory(): Promise<void> {
    if (loading || navigation.scanning || !conversationId(path)) return;
    const task = loading = new AbortController();
    const timeout = window.setTimeout(() => task.abort('timeout'), 60_000);
    const current = () => loading === task && location.pathname === path;
    const accept = (page: ConversationIndex) => {
      if (!current() || task.signal.aborted || page.conversationId !== id || index.completeness === 'complete') return;
      if (index.branchId && page.branchId && index.branchId !== page.branchId) return;
      // Don't drop a newly appended question, a branch edit, or a previously
      // discovered window while a slow cursor response is arriving.
      const ids = new Set(page.messages.map(m => m.id));
      if (index.messages.some(m => !ids.has(m.id)) || domMessages.some(m => !ids.has(m.id))) return;
      index = page;
      receivedSnapshot = true;
      refresh();
      if (!navigation.running && page.completeness === 'partial') {
        panel.setLoadStatus(`正在补全目录，已读取 ${page.messages.length} 次提问…`);
      }
    };
    panel.setLoading(true);
    panel.setStatus('正在后台读取当前会话…');
    try {
      const result = await loadHistory(id, task.signal, accept);
      if (result) accept(result);
    } catch { /* Keep the verified prefix on network or extension reload failures. */ }
    finally {
      clearTimeout(timeout);
      if (current()) {
        loading = null;
        panel.setLoading(false);
        if (!navigation.running) {
          if (task.signal.aborted) panel.setLoadStatus(task.signal.reason === 'timeout' ? '后台读取超时，已保留目录' : '已取消，已保留收集到的目录');
          else panel.setLoadStatus(index.completeness === 'complete' ? '当前分支目录已完整加载' : '后台未能确认完整目录，可重试或选择滚动扫描');
        }
      }
    }
  }

  function updateTheme(): void {
    const root = document.documentElement;
    const theme = root.getAttribute('data-theme');
    const style = getComputedStyle(root);
    let dark = root.classList.contains('dark') || theme === 'dark' || style.colorScheme === 'dark';
    if (!dark && !root.classList.contains('light') && theme !== 'light') {
      const rgb = (getComputedStyle(document.body ?? root).backgroundColor).match(/\d+(?:\.\d+)?/g)?.map(Number);
      if (rgb && rgb.length >= 3 && (rgb.length < 4 || rgb[3] > 0)) dark = rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722 < 128;
      else dark = matchMedia('(prefers-color-scheme: dark)').matches;
    }
    panel.setTheme(dark);
  }

  function updateActive(): void {
    activeFrame = 0;
    if (!surface || navigation.running || awaitingDom) return;
    // The native router and a clamped last prompt can land below the reading
    // baseline. Keep that visible selection until scrolling resumes.
    if (selection) {
      const bubble = domMessages.find(m => m.id === selection?.id)?.element;
      const top = viewportTop(surface.scroller);
      const rect = bubble?.getBoundingClientRect();
      if (bubble?.isConnected && rect && rect.bottom > top && rect.top < top + surface.scroller.clientHeight &&
          Math.abs(surface.scroller.scrollTop - selection.scrollTop) <= 2) return;
      selection = null;
    }
    const baseline = viewportTop(surface.scroller) + 110;
    let selected: string | null = null;
    let bestTop = -Infinity;
    for (const [el, owner] of mountedOwners) {
      if (!el.isConnected) continue;
      const top = el.getBoundingClientRect().top;
      if (selected === null || (top <= baseline ? bestTop > baseline || top >= bestTop : bestTop > baseline && top < bestTop)) {
        selected = owner;
        bestTop = top;
      }
    }
    if (selected || !index.messages.length) panel.setActive(selected);
  }

  function onScroll(): void {
    if (!activeFrame) activeFrame = requestAnimationFrame(updateActive);
  }

  function scheduleRefresh(): void {
    if (mutationTimer) return;
    mutationTimer = window.setTimeout(() => { mutationTimer = 0; refresh(); }, 120);
  }

  function bindSurface(next: Surface | null): void {
    if (surface?.root === next?.root && surface?.scroller === next?.scroller) return;
    if (!navigation.routing) navigation.cancel('route');
    surfaceObserver?.disconnect();
    scrollTarget?.removeEventListener('scroll', onScroll);
    surface = next;
    domMessages = [];
    mountedOwners.clear();
    if (!next) return;
    previousTop = next.scroller.scrollTop;
    scrollTarget = next.scroller === document.scrollingElement ? document : next.scroller;
    scrollTarget.addEventListener('scroll', onScroll, { passive: true });
    const promptSelector = '[data-user-message-bubble], [data-message-author-role="user"]';
    const relevant = promptSelector + ', [data-message-id], [data-chatgpt-search-message-ids], [data-turn-key]';
    surfaceObserver = new MutationObserver(records => {
      if (mutationTimer) return;
      for (const record of records) {
        const parent = record.target instanceof Element ? record.target : record.target.parentElement;
        if (record.type === 'attributes' || parent?.closest(promptSelector) ||
            [...record.addedNodes, ...record.removedNodes].some(n => n instanceof Element &&
              (n.matches(relevant) || n.querySelector(relevant)))) {
          scheduleRefresh();
          return;
        }
      }
      // Streamed assistant text shifts geometry without changing the index.
      onScroll();
    });
    surfaceObserver.observe(next.root, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['data-message-id', 'data-chatgpt-search-message-ids', 'data-user-message-bubble', 'data-message-author-role', 'data-turn-key', 'hidden', 'aria-hidden', 'inert', 'aria-busy'] });
  }

  function refresh(direction?: 'up' | 'down'): void {
    if (location.pathname !== path) { routeChanged(); return; }
    const next = findSurface();
    bindSurface(next);
    if (surface) {
      domMessages = collectMessages(surface);
      if (awaitingDom) {
        const ids = new Set(index.messages.map(m => m.id));
        const matchesSnapshot = receivedSnapshot && domMessages.length > 0 && domMessages.every(m => ids.has(m.id));
        const replaced = domMessages.length > 0 && domMessages.every(m => !staleIds.has(m.id));
        if (matchesSnapshot || replaced) {
          awaitingDom = false;
          staleIds.clear();
        } else domMessages = [];
      }
      const actualDirection = direction ?? (surface.scroller.scrollTop < previousTop ? 'up' : 'down');
      previousTop = surface.scroller.scrollTop;
      if (!navigation.scanning && !awaitingDom) {
        const elements = messageElements(surface);
        let batch = domMessages;
        // A virtualized viewport may contain only the newly appended user bubble,
        // while the preceding assistant message still provides a branch anchor.
        if (index.completeness === 'complete' && batch.length && !batch.some(m => index.messages.some(x => x.id === m.id))) {
          const owners = new Map(index.timeline.map(t => [t.id, t.userId]));
          const firstTop = batch[0].element.getBoundingClientRect().top;
          const preceding = [...elements].map(([mid, element]) => ({
            id: owners.get(mid), top: element.getBoundingClientRect().top,
          })).filter(a => a.id && a.top < firstTop).sort((a, b) => b.top - a.top)[0];
          const anchor = index.messages.find(m => m.id === preceding?.id);
          if (anchor) batch = [{ ...batch[0], ...anchor }, ...batch];
        }
        const previous = index;
        index = mergeDom(index, batch, actualDirection);
        // A new prompt takes ownership of scrolling. Do not pull the reader
        // back to the old target if the host went to the bottom to display it.
        if (previous.completeness === 'complete' && index.messages.length > previous.messages.length &&
            index.messages.at(-1)?.id !== previous.messages.at(-1)?.id) {
          navigation.cancel('replace');
          panel.setStatus();
        }
        if ((previous.branchId && !index.branchId) || (previous.completeness === 'complete' && index.completeness === 'partial')) {
          navigation.cancel('route');
          cancelHistory();
          panel.setStatus();
        }
        const owners = new Map(index.timeline.map(t => [t.id, t.userId]));
        const users = new Set(domMessages.map(m => m.id));
        const known = new Set(index.messages.map(m => m.id));
        let owner: string | null = null;
        mountedOwners = new Map(domMessages.map(m => [m.element, m.id]));
        const mounted = [...elements].map(([mid, element]) => ({ mid, element, top: element.getBoundingClientRect().top }))
          .sort((a, b) => a.top - b.top);
        for (const entry of mounted) {
          owner = users.has(entry.mid) ? entry.mid : owners.get(entry.mid) ?? owner;
          if (owner && known.has(owner)) {
            owners.set(entry.mid, owner);
            mountedOwners.set(entry.element, owner);
          }
        }
        if (owners.size !== index.timeline.length || index.timeline.some(t => owners.get(t.id) !== t.userId)) {
          index = { ...index, timeline: [...owners].map(([mid, userId]) => ({ id: mid, userId })) };
        }
      }
    }
    panel.update(index, !!surface && (!!conversationId(path) || index.messages.length > 0));
    onScroll();
  }

  function routeChanged(): void {
    selection = null;
    navigation.cancel('route');
    cancelHistory();
    const promotion = !conversationId(path) && !!conversationId(location.pathname);
    staleIds = new Set(domMessages.map(m => m.id));
    awaitingDom = !promotion && staleIds.size > 0;
    receivedSnapshot = false;
    path = location.pathname;
    id = conversationId(path) ?? `draft:${path}`;
    index = promotion ? { ...index, conversationId: id } : emptyIndex(id);
    panel.setActive(null);
    panel.update(index, false);
    bindSurface(null);
    refresh();
    window.dispatchEvent(new Event(READY_EVENT));
  }

  window.addEventListener(SNAPSHOT_EVENT, event => {
    const detail: unknown = (event as CustomEvent).detail;
    if (typeof detail !== 'string' || detail.length > MAX_BRIDGE_SIZE) return;
    if (location.pathname !== path) routeChanged();
    try {
      const parsed: unknown = JSON.parse(detail);
      if (!validateIndex(parsed, id)) return;
      const branchChanged = !!index.branchId && !!parsed.branchId && index.branchId !== parsed.branchId;
      if (branchChanged) {
        navigation.cancel('route');
        cancelHistory();
        selection = null;
        const fresh = new Set(parsed.messages.map(m => m.id));
        staleIds = new Set(domMessages.filter(m => !fresh.has(m.id)).map(m => m.id));
        awaitingDom = staleIds.size > 0;
        panel.setActive(null);
        panel.setStatus();
      } else if (parsed.completeness === 'partial' && index.messages.length) {
        // A native message route can return only a small middle window.
        // Preserve the existing verified directory if this is a subset.
        const orders = new Map(index.messages.map(m => [m.id, m.order]));
        const start = orders.get(parsed.messages[0]?.id);
        if (!parsed.messages.length || (start !== undefined &&
            parsed.messages.every((m, i) => orders.get(m.id) === start + i) &&
            (index.completeness === 'complete' || parsed.messages.length < index.messages.length))) return;
      }
      if (navigation.scanning && parsed.completeness === 'complete') {
        navigation.cancel();
        panel.setStatus('当前分支目录已完整加载');
      }
      index = parsed;
      receivedSnapshot = true;
      refresh();
    } catch { /* Treat page-origin events as untrusted input. */ }
  });

  const shellObserver = new MutationObserver(records => {
    // Shadow DOM changes are not observed. Ignore unrelated page streaming here;
    // the bound conversation observer batches those changes separately.
    if (records.some(r => [...r.addedNodes, ...r.removedNodes].some(n => n instanceof Element &&
      (n.matches('main, [role="main"], .thread-scroll-container') || !!n.querySelector('main, [role="main"], .thread-scroll-container'))))) scheduleRefresh();
  });
  shellObserver.observe(document.body ?? document.documentElement, { childList: true, subtree: true });
  new MutationObserver(updateTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateTheme);
  window.addEventListener('resize', scheduleRefresh, { passive: true });
  window.addEventListener('popstate', event => {
    if (location.pathname !== path) routeChanged();
    else if (event.isTrusted && navigation.routing) navigation.cancel('user');
  });
  // pushState doesn't fire popstate, and runs in another JavaScript world.
  window.setInterval(() => {
    if (location.pathname !== path) routeChanged();
    else if (!surface || !surface.root.isConnected || surface.root.getClientRects().length === 0) refresh();
  }, 350);
  updateTheme();
  refresh();
  window.dispatchEvent(new Event(READY_EVENT));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
