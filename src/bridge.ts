import { installHistoryReader } from './history';
import { installOffsetReader } from './layout';
import { conversationId, READY_EVENT, SNAPSHOT_EVENT, type ConversationIndex } from './types';

// Observe host loads without changing the response consumed by the application.
let observed: { id: string; path: string; headers?: Headers } | null = null;
const historyReader = installHistoryReader(id => observed?.id === id ? observed : null);
installOffsetReader();
let latestSequence = 0;
let nextSequence = 0;
let route = location.pathname;

function syncRoute(): void {
  if (route === location.pathname) return;
  route = location.pathname;
  observed = null;
  historyReader.reset();
  latestSequence = 0;
}

interface Pending {
  id: string;
  path: string;
  route: string;
  sequence: number;
  cursor: string | null;
  anchor: ConversationIndex | null;
}

function request(url: unknown): Pending | null {
  try {
    syncRoute();
    const parsed = new URL(String(url), location.href);
    if (parsed.origin !== location.origin) return null;
    const match = parsed.pathname.match(/^\/backend-api\/(?:f\/)?conversations?\/([a-zA-Z0-9-]+)(\/messages)?\/?$/);
    if (!match || match[1] !== conversationId(route) || parsed.searchParams.has('after')) return null;
    const cursor = parsed.searchParams.get('before');
    if (match[2] || cursor !== null) {
      if (!cursor || cursor !== historyReader.before || parsed.searchParams.getAll('before').length !== 1) return null;
    }
    return { id: match[1], path: parsed.pathname, route, sequence: ++nextSequence,
      cursor, anchor: cursor ? historyReader.index : null };
  } catch { return null; }
}

function publish(index: ConversationIndex): void {
  window.dispatchEvent(new CustomEvent(SNAPSHOT_EVENT, { detail: JSON.stringify(index) }));
}

function accept(value: unknown, pending: Pending): void {
  if (pending.route !== location.pathname || pending.sequence < latestSequence) return;
  const index = historyReader.observe(value, pending.id, pending.cursor, pending.anchor);
  if (!index) return;
  latestSequence = pending.sequence;
  publish(index);
}

const originalFetch = window.fetch;
window.fetch = function (...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
  const input = args[0];
  const url = input instanceof Request ? input.url : input;
  const method = String(args[1]?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const pending = method === 'GET' ? request(url) : null;
  if (pending && !pending.cursor) {
    const headers = args[1]?.headers ?? (input instanceof Request ? input.headers : undefined);
    observed = { id: pending.id, path: pending.path, headers: new Headers(headers) };
  }
  const result = Reflect.apply(originalFetch, this, args) as ReturnType<typeof fetch>;
  if (pending) void result.then(response => {
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) return;
    const size = Number(response.headers.get('content-length'));
    if (size > 32_000_000) return;
    void response.clone().text().then(raw => {
      if (raw.length <= 32_000_000) accept(JSON.parse(raw), pending);
    }).catch(() => {});
  }).catch(() => {});
  return result;
};

const xhrRequests = new WeakMap<XMLHttpRequest, Pending>();
const originalOpen = XMLHttpRequest.prototype.open;
const originalSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
  xhrRequests.delete(this);
  const pending = method.toUpperCase() === 'GET' ? request(url) : null;
  if (pending) xhrRequests.set(this, pending);
  Reflect.apply(originalOpen, this, [method, url, ...rest]);
} as typeof originalOpen;
XMLHttpRequest.prototype.send = function (...args: Parameters<XMLHttpRequest['send']>) {
  const pending = xhrRequests.get(this);
  if (pending) this.addEventListener('load', () => {
    try {
      if (this.status < 200 || this.status >= 300) return;
      if (this.responseType === 'json') accept(this.response, pending);
      else if ((this.responseType === '' || this.responseType === 'text') && this.responseText.length <= 32_000_000) {
        accept(JSON.parse(this.responseText), pending);
      }
    } catch { /* Schema or response type is unsupported; DOM fallback stays available. */ }
  }, { once: true });
  return Reflect.apply(originalSend, this, args);
};

window.addEventListener(READY_EVENT, () => {
  syncRoute();
  const index = historyReader.index;
  if (index && index.conversationId === conversationId(route)) publish(index);
});

// Do not retain another conversation's text after SPA navigation.
window.setInterval(syncRoute, 300);
