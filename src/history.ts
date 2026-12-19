import { parseConversation, parseHistoryPage, validateIndex } from './parser';
import { CANCEL_LOAD_EVENT, LOAD_EVENT, LOADED_EVENT, MAX_BRIDGE_SIZE, conversationId, type ConversationIndex } from './types';

interface HistoryState {
  chain: symbol;
  index: ConversationIndex;
  before: string | null;
  used: Set<string>;
  // A page with a broken next cursor can still supply verified messages.
  // Retry its request and verify the same prefix before advancing again.
  retrySize?: number;
}

function fits(index: ConversationIndex): boolean {
  // Leave room for the load key and progress envelope.
  return index.timeline.length <= 100_000 && index.messages.length <= 50_000 &&
    JSON.stringify(index).length <= MAX_BRIDGE_SIZE - 128;
}

function compatible(a: ConversationIndex, b: ConversationIndex): boolean {
  return a.conversationId === b.conversationId && (!a.branchId || !b.branchId || a.branchId === b.branchId);
}

function head(payload: unknown, id: string): HistoryState | null {
  const page = parseHistoryPage(payload, id);
  // A navigation response centered on a message is not a new latest page.
  // Such a page can only extend the chain via a matching "before" request.
  if (page?.hasNext) return null;
  const index = page?.index ?? parseConversation(payload, id);
  if (!index || !fits(index)) return null;
  return { chain: Symbol(), index, before: page?.reachesLatest ? page.before : null, used: new Set() };
}

function extend(state: HistoryState, payload: unknown, cursor: string): HistoryState | null {
  const current = state.index;
  if (!cursor || cursor !== state.before || state.used.has(cursor) || state.used.size >= 1000) return null;
  const page = parseHistoryPage(payload, current.conversationId);
  if (!page || page.hasNext === false || !compatible(current, page.index) || !page.index.timeline.length) return null;
  const older = page.index;
  // Some endpoints repeat the boundary. Only a contiguous suffix/prefix
  // overlap is consistent with the requested cursor and chronological order.
  const known = new Set(current.timeline.map(t => t.id));
  const overlap = older.timeline.findIndex(t => known.has(t.id));
  const added = overlap < 0 ? older.timeline.length : overlap;
  if (state.retrySize != null ? added !== 0 || older.timeline.length !== state.retrySize : !added) return null;
  for (let i = added; i < older.timeline.length; i++) {
    const a = older.timeline[i], b = current.timeline[i - added];
    if (a.id !== b?.id || (a.id === a.userId) !== (b.id === b.userId)) return null;
  }
  const prefix = older.timeline.slice(0, added);
  const owner = prefix.at(-1)?.userId;
  const timeline = prefix.concat(owner ? current.timeline.map(t => t.userId ? t : { ...t, userId: owner }) : current.timeline);
  const users = older.messages.filter(m => !known.has(m.id));
  const messages = users.concat(current.messages.map(m => ({ ...m, order: m.order + users.length })));
  const index: ConversationIndex = {
    conversationId: current.conversationId, branchId: current.branchId ?? older.branchId,
    completeness: page.atStart ? 'complete' : 'partial', messages, timeline,
  };
  if (!fits(index)) return null;
  if (!page.atStart && (!page.before || page.before === cursor || state.used.has(page.before))) {
    return { ...state, index, retrySize: older.timeline.length };
  }
  return { chain: state.chain, index, before: page.before, used: new Set(state.used).add(cursor) };
}

// The page chooses the conversation through its URL. Events cannot supply a
// request URL, headers or cursor. Keep exactly one in-memory chain per route.
export function installHistoryReader(requestFor: (id: string) => { path: string; headers?: Headers } | null) {
  const fetchPage = window.fetch.bind(window);
  let state: HistoryState | null = null;
  let active: { key: string; controller: AbortController } | null = null;

  function observe(payload: unknown, id: string, cursor: string | null, anchor: ConversationIndex | null): ConversationIndex | null {
    if (id !== conversationId(location.pathname)) return null;
    if (cursor !== null) {
      if (!state || state.index !== anchor || state.index.conversationId !== id) return null;
      const next = extend(state, payload, cursor);
      if (!next) return null;
      state = next;
    } else {
      const next = head(payload, id);
      if (!next) return null;
      if (state && compatible(state.index, next.index) && next.index.completeness === 'partial') {
        const old = state.index.timeline, incoming = next.index.timeline;
        const offset = old.findIndex(t => t.id === incoming[0]?.id);
        // Re-fetching an already known slice must not erase older messages
        // or invalidate a pending cursor. Allow an updated first-page cursor.
        if (!incoming.length || (offset >= 0 && incoming.every((t, i) => t.id === old[offset + i]?.id) &&
            (old.length > incoming.length || state.index.completeness === 'complete' ||
             !next.before || next.before === state.before))) return null;
      }
      state = next;
    }
    return state.index;
  }

  window.addEventListener(CANCEL_LOAD_EVENT, event => {
    if (active && active.key === (event as CustomEvent).detail) active.controller.abort();
  });
  window.addEventListener(LOAD_EVENT, async event => {
    const path = location.pathname;
    const id = conversationId(path);
    const key: unknown = (event as CustomEvent).detail;
    if (!id || typeof key !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(key)) return;
    active?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    active = { key, controller };
    const observed = requestFor(id);
    const live = () => !signal.aborted && path === location.pathname;
    const send = (index: ConversationIndex | null, progress = false) => {
      const detail = JSON.stringify({ key, index, progress });
      window.dispatchEvent(new CustomEvent(LOADED_EVENT, { detail }));
    };
    const read = async (url: URL): Promise<unknown> => {
      const response = await fetchPage(url, { headers: observed?.headers, signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error' });
      if (!live() || !response.ok || !response.headers.get('content-type')?.includes('json') ||
          Number(response.headers.get('content-length')) > 32_000_000) return null;
      const raw = await response.text();
      return live() && raw.length <= 32_000_000 ? JSON.parse(raw) : null;
    };
    let result: ConversationIndex | null = null;
    try {
      if (!state?.before || state.index.conversationId !== id) {
        const paths = new Set([observed?.path, '/backend-api/conversations/' + id, '/backend-api/conversation/' + id]);
        for (const endpoint of paths) {
          if (!endpoint || !live()) continue;
          const anchor = state;
          const payload = await read(new URL(endpoint, location.origin));
          if (!live() || anchor !== state) return;
          const next = head(payload, id);
          if (!next || (!next.before && next.index.completeness !== 'complete')) continue;
          if (anchor?.index.conversationId === id && !compatible(anchor.index, next.index)) return;
          state = next;
          if (next.before) send(next.index, true);
          break;
        }
      }
      while (live() && state?.before && state.index.conversationId === id && state.used.size < 1000) {
        const anchor: HistoryState = state;
        const cursor: string = state.before;
        const older = new URL('/backend-api/conversations/' + id + '/messages', location.origin);
        older.search = new URLSearchParams({ before: cursor, num_turns: '100', include_has_versions: 'true' }).toString();
        const payload = await read(older);
        if (!live()) return;
        if (state !== anchor) {
          // ChatGPT may fetch this same cursor while the user is navigating.
          // Continue only if the very same verified chain already advanced.
          if (state?.chain === anchor.chain && state.used.has(cursor) && !state.retrySize) continue;
          return;
        }
        const next = extend(anchor, payload, cursor);
        if (!next) return;
        state = next;
        if (next.index.completeness === 'partial') send(next.index, true);
        if (next.retrySize) return;
      }
      if (state?.index.conversationId === id && state.index.completeness === 'complete') result = state.index;
    } catch { /* Keep every verified page and retry the failed request on demand. */ }
    finally {
      if (active?.controller === controller) active = null;
      if (live()) send(result);
    }
  });
  return {
    observe,
    get index() { return state?.index ?? null; },
    get before() { return state?.before ?? null; },
    reset() {
      active?.controller.abort();
      state = null;
    },
  };
}

export function loadHistory(id: string, signal: AbortSignal, onProgress?: (index: ConversationIndex) => void): Promise<ConversationIndex | null> {
  return new Promise(resolve => {
    const key = crypto.randomUUID();
    const finish = (index: ConversationIndex | null) => {
      signal.removeEventListener('abort', cancel);
      window.removeEventListener(LOADED_EVENT, received);
      resolve(index);
    };
    const cancel = () => {
      window.dispatchEvent(new CustomEvent(CANCEL_LOAD_EVENT, { detail: key }));
      finish(null);
    };
    const received = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      if (typeof detail !== 'string' || detail.length > MAX_BRIDGE_SIZE) return;
      try {
        const result = JSON.parse(detail);
        if (result?.key !== key) return;
        const index = validateIndex(result.index, id) ? result.index : null;
        if (result.progress === true) {
          if (index?.completeness === 'partial') onProgress?.(index);
        } else finish(index?.completeness === 'complete' ? index : null);
      } catch { /* Ignore unrelated or malformed page events. */ }
    };
    if (signal.aborted || id !== conversationId(location.pathname)) { finish(null); return; }
    window.addEventListener(LOADED_EVENT, received);
    signal.addEventListener('abort', cancel, { once: true });
    window.dispatchEvent(new CustomEvent(LOAD_EVENT, { detail: key }));
  });
}
