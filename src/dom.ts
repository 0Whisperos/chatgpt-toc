import { label, type DomMessage } from './types';

export interface Surface { root: HTMLElement; scroller: HTMLElement }
export interface Anchor { id: string | null; offset: number; scrollTop: number }
const bubbleSelector = '[data-user-message-bubble], [data-message-author-role="user"]';
const userSelector = `${bubbleSelector}, [data-chatgpt-search-unit-key$=":user"]`;
const turnSelector = '[data-turn-key], [data-content-search-turn-key], [data-testid^="conversation-turn-"], article';
const fallbackIds = new WeakMap<Element, string>();
const lastPrompt = new WeakMap<HTMLElement, WeakRef<HTMLElement>>();
let nextFallback = 0;

// Share ancestor checks only within a synchronous read pass. A placeholder
// can become interactive on the very next frame without changing its ID.
function shown(element: Element, cache: Map<Element, boolean>): boolean {
  const cached = cache.get(element);
  if (cached !== undefined) return cached;
  let ok = !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true' &&
    !element.hasAttribute('inert');
  if (ok) {
    const css = getComputedStyle(element);
    ok = css.display !== 'none' && css.visibility !== 'hidden' && css.visibility !== 'collapse' &&
      (!element.parentElement || shown(element.parentElement, cache));
  }
  cache.set(element, ok);
  return ok;
}

function rendered(element: Element, cache: Map<Element, boolean>): boolean {
  return element.isConnected && element.getClientRects().length > 0 && shown(element, cache);
}

export function visible(element: Element): boolean {
  return rendered(element, new Map());
}

export function findSurface(): Surface | null {
  const mains = [...document.querySelectorAll<HTMLElement>('main, [role="main"]')].filter(visible);
  for (const root of mains.reverse()) {
    const preferred = [...root.querySelectorAll<HTMLElement>('[data-app-action-timeline-scroll], .thread-scroll-container, [role="region"]')]
      .find(e => visible(e) && e.clientHeight > 0 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
    if (preferred) return { root, scroller: preferred };
    const user = root.querySelector<HTMLElement>(userSelector);
    if (!user || !visible(user)) continue;
    for (let ancestor = user.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(ancestor).overflowY) && ancestor.clientHeight > 0) {
        return { root, scroller: ancestor };
      }
    }
    return { root, scroller: document.scrollingElement as HTMLElement || root };
  }
  return null;
}

export function idFor(element: Element): string | null {
  const wrapper = element.closest('[data-message-id], [data-chatgpt-search-message-ids]');
  const id = wrapper?.getAttribute('data-message-id') ?? wrapper?.getAttribute('data-chatgpt-search-message-ids');
  return id?.match(/[^\s,]+/)?.[0] ?? element.closest('[data-turn-key]')?.getAttribute('data-turn-key') ?? null;
}

function promptId(element: HTMLElement): string {
  const id = idFor(element);
  if (id) return id;
  const turnId = element.closest('[data-testid^="conversation-turn-"]')?.getAttribute('data-testid');
  if (turnId) return `dom:${turnId}`;
  let fallback = fallbackIds.get(element);
  if (!fallback) {
    fallback = `ephemeral:${++nextFallback}`;
    fallbackIds.set(element, fallback);
  }
  return fallback;
}

export function findPrompt(surface: Surface, id: string): HTMLElement | null {
  if (!id) return null;
  const cache = new Map<Element, boolean>();
  const matches = (el: HTMLElement) => surface.root.contains(el) && surface.scroller.contains(el) &&
    el.hasChildNodes() && !el.querySelector(bubbleSelector) && promptId(el) === id &&
    el.isConnected && el.getBoundingClientRect().height > 0 && shown(el, cache);
  // Alignment checks usually revisit the same prompt for several frames.
  // Revalidate its identity as virtualizers may reuse nodes for another turn.
  const recent = lastPrompt.get(surface.root)?.deref();
  if (recent?.matches(bubbleSelector) && matches(recent)) return recent;
  const found = (el: HTMLElement) => {
    lastPrompt.set(surface.root, new WeakRef(el));
    return el;
  };
  if (id.startsWith('ephemeral:')) {
    for (const el of surface.root.querySelectorAll<HTMLElement>(bubbleSelector)) {
      if (fallbackIds.get(el) === id && matches(el)) return found(el);
    }
    return null;
  }
  const key = CSS.escape(id);
  // Some search wrappers list comma- or whitespace-separated IDs. Verify
  // the bubble's own exact ID even after the selector yields a candidate.
  let selector = `[data-message-id="${key}"], [data-chatgpt-search-message-ids*="${key}"], [data-turn-key="${key}"]`;
  if (id.startsWith('dom:')) selector += `, [data-testid="${CSS.escape(id.slice(4))}"]`;
  for (const anchor of surface.root.querySelectorAll<HTMLElement>(selector)) {
    if (anchor.matches(bubbleSelector) && matches(anchor)) return found(anchor);
    for (const el of anchor.querySelectorAll<HTMLElement>(bubbleSelector)) {
      if (matches(el)) return found(el);
    }
  }
  return null;
}

export function mountedPrompts(surface: Surface): Array<{ id: string; element: HTMLElement }> {
  const entries: Array<{ id: string; element: HTMLElement }> = [];
  const seen = new Set<string>();
  const cache = new Map<Element, boolean>();
  const candidates = surface.root.querySelectorAll<HTMLElement>(userSelector);
  for (const element of candidates) {
    if (!surface.scroller.contains(element) || !element.hasChildNodes() || element.querySelector(userSelector)) continue;
    // A text-bearing search unit can supply an index entry on older pages.
    // A wrapper alone never confirms a successful navigation in findPrompt.
    if (!element.matches(bubbleSelector) && !element.textContent?.trim()) continue;
    if (!rendered(element, cache)) continue;
    const id = promptId(element);
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, element });
  }
  return entries;
}

export function collectMessages(surface: Surface): DomMessage[] {
  const entries: DomMessage[] = [];
  const excluded = 'button, svg, .sr-only, [aria-hidden="true"], annotation';
  for (const { id, element } of mountedPrompts(surface)) {
    let content = element;
    if (element.querySelector(excluded)) {
      content = element.cloneNode(true) as HTMLElement;
      content.querySelectorAll(excluded).forEach(e => e.remove());
    }
    let text = content.textContent?.trim() ?? '';
    if (!text) {
      const attachments = [...element.querySelectorAll('img[alt], [data-filename]')]
        .map(e => e.getAttribute('alt') || e.getAttribute('data-filename')).filter(Boolean);
      text = attachments.length ? `[附件：${attachments.join('、')}]` : '（附件消息）';
    }
    const turn = element.closest<HTMLElement>(turnSelector) ?? element;
    entries.push({ id, text: text.slice(0, 16_000), order: entries.length, source: 'dom', element, turn });
  }
  return entries;
}

export function messageElements(surface: Surface): Map<string, HTMLElement> {
  const elements = new Map<string, HTMLElement>();
  const cache = new Map<Element, boolean>();
  for (const e of surface.root.querySelectorAll<HTMLElement>('[data-message-id], [data-chatgpt-search-message-ids]')) {
    if (!surface.scroller.contains(e) || !rendered(e, cache)) continue;
    for (const id of (e.getAttribute('data-message-id') ?? e.getAttribute('data-chatgpt-search-message-ids') ?? '').split(/[\s,]+/)) {
      if (id) elements.set(id, e);
    }
  }
  return elements;
}

export function viewportTop(scroller: HTMLElement): number {
  return scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
}

export function captureAnchor(surface: Surface): Anchor {
  const top = viewportTop(surface.scroller);
  const candidates = [...messageElements(surface)].map(([id, el]) => ({ id, offset: el.getBoundingClientRect().top - top }));
  const candidate = candidates.sort((a, b) => Math.abs(a.offset - 80) - Math.abs(b.offset - 80))[0];
  return { id: candidate?.id ?? null, offset: candidate?.offset ?? 0, scrollTop: surface.scroller.scrollTop };
}

export function restoreAnchor(surface: Surface, anchor: Anchor): void {
  const element = anchor.id ? messageElements(surface).get(anchor.id) : null;
  if (element) surface.scroller.scrollTop += element.getBoundingClientRect().top - viewportTop(surface.scroller) - anchor.offset;
  else surface.scroller.scrollTop = anchor.scrollTop;
}

export function summary(text: string): string { return label(text).slice(0, 180); }
