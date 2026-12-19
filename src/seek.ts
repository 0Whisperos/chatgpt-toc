import { findPrompt, messageElements, mountedPrompts, viewportTop, type Surface } from './dom';
import { conversationId, type ConversationIndex } from './types';

export const LANDING_PX = 84;
export const TOLERANCE_PX = 6;

// Only navigate to a message in the current conversation. A DOM fallback
// identifier is meaningful only in the document that assigned it.
export function routeToMessage(index: ConversationIndex, id: string): boolean {
  if (location.origin !== 'https://chatgpt.com' || conversationId(location.pathname) !== index.conversationId ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) ||
      !index.messages.some(m => m.id === id) ||
      (index.completeness === 'complete' && index.messages.at(-1)?.id === id)) return false;
  try {
    const url = new URL(location.href);
    if (url.searchParams.get('message') !== id) {
      url.searchParams.set('message', id);
      history.pushState(history.state, '', url);
    }
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    return true;
  } catch { return false; }
}

type Wait = (ms?: number) => Promise<boolean>;
interface Anchor { order: number; top: number }

// An exact, ID-matched layout entry means the host already has the turn.
// Give its virtualizer a short chance to mount it before asking the router.
export async function seekMeasured(surface: Surface, id: string, top: number, wait: Wait): Promise<HTMLElement | null> {
  surface.scroller.scrollTo({ top: top - LANDING_PX, behavior: 'instant' });
  for (let i = 0; i < 8 && await wait(i ? 40 : 0); i++) {
    const bubble = findPrompt(surface, id);
    if (bubble) return bubble;
  }
  return null;
}

// The renderer may show a single tall answer without any user bubbles.
// An answer bounds the direction but is not a successful landing.
function anchors(surface: Surface, orders: Map<string, number>, index: ConversationIndex): Anchor[] {
  const origin = surface.scroller.scrollTop - viewportTop(surface.scroller);
  const prompts = mountedPrompts(surface);
  const result: Anchor[] = [];
  const add = (id: string, element: HTMLElement) => {
    const order = orders.get(id);
    if (order !== undefined) result.push({ order, top: origin + element.getBoundingClientRect().top });
  };
  for (const prompt of prompts) add(prompt.id, prompt.element);
  if (!result.length) {
    const elements = messageElements(surface);
    for (const entry of index.timeline) {
      const el = elements.get(entry.id);
      if (entry.userId && el) add(entry.userId, el);
    }
  }
  return result.sort((a, b) => a.order - b.order);
}

// Local fallback for old pages, the final prompt, or a missing router.
// Wait for actual mounted content between jumps. After a prepend, even a
// previously correct pixel bound refers to a different part of the thread.
export async function seekLocal(surface: Surface, index: ConversationIndex, id: string, wait: Wait): Promise<HTMLElement | null> {
  const { scroller } = surface;
  const locate = () => findPrompt(surface, id);
  const orders = new Map(index.messages.map(m => [m.id, m.order]));
  const order = orders.get(id);
  if (order === undefined || id.startsWith('ephemeral:')) return null;
  const scroll = (top: number) => scroller.scrollTo({ top, behavior: 'instant' });
  const last = index.messages.length - 1;
  const complete = index.completeness === 'complete';
  let height = scroller.scrollHeight;
  let low = 0;
  let high = height;
  if (complete && (order === last || order === 0)) {
    scroll(order === 0 ? 0 : height);
  } else {
    const points = anchors(surface, orders, index);
    const first = points[0], end = points.at(-1);
    let y = order / Math.max(last, 1) * height - LANDING_PX;
    if (first && end && end.order > first.order &&
        (!complete || (order >= first.order - 3 && order <= end.order + 3))) {
      y = first.top + (order - first.order) * (end.top - first.top) / (end.order - first.order) - LANDING_PX;
    }
    scroll(y);
  }

  let priorWindow = '';
  let movedAt = Date.now();
  let boundarySince = 0;
  let atTopOrder: number | undefined;
  let oldTop: Anchor | undefined;
  let steps = 0;
  while (steps < 32 && await wait(priorWindow ? 40 : 0)) {
    const target = locate();
    if (target) return target;
    const now = Date.now();
    const points = anchors(surface, orders, index);
    const first = points[0], end = points.at(-1);
    if (!first || !end) { priorWindow = 'loading'; continue; }
    const current = scroller.scrollTop;
    const up = order <= first.order;
    const nextHeight = scroller.scrollHeight;
    if (nextHeight !== height) {
      low = 0;
      high = height = nextHeight;
      // The host prepended another page while preserving the reader's anchor.
      // Measure that anchor anew. No binary search through pages already visited.
      oldTop = points.find(p => p.order === atTopOrder);
    }
    const windowKey = [first.order, end.order, height].join('/');
    // A stale, still mounted window must not drive a second scroll before
    // the host has had a chance to process the first one.
    if (windowKey === priorWindow && now - movedAt < 130) continue;
    priorWindow = windowKey;
    if (up ? current <= 1 : current + scroller.clientHeight >= height - 1) {
      if (up && first.order !== atTopOrder) {
        atTopOrder = first.order;
        boundarySince = now;
      }
      boundarySince ||= now;
      if (now - boundarySince > 1100) return null;
      continue;
    }
    boundarySince = 0;
    let next: number;
    if (up && oldTop && oldTop.order > order && current > 1 && low === 0) {
      next = 0;
    } else if (!up && oldTop && oldTop.order > order && oldTop.top > first.top) {
      next = first.top + (order - first.order) / (oldTop.order - first.order) * (oldTop.top - first.top) - LANDING_PX;
      oldTop = undefined;
    } else if (first.order < order && order < end.order) {
      next = first.top + (order - first.order) / (end.order - first.order) * (end.top - first.top) - LANDING_PX;
    } else if (!complete) {
      next = current + (up ? -1 : 1) * Math.max(100, scroller.clientHeight * 0.75);
    } else {
      if (up) high = Math.min(high, current);
      else low = Math.max(low, current);
      next = (low + high) / 2;
      if ((order === 0 || high < scroller.clientHeight) && up) next = 0;
      if ((order === last || height - low < scroller.clientHeight) && !up) next = height;
    }
    if (Math.abs(current - next) < 2) return null;
    scroll(next);
    steps++;
    movedAt = now;
  }
  return null;
}
