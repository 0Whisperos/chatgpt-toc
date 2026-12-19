import { OFFSET_EVENT, OFFSET_RESULT_EVENT } from './types';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields | undefined {
  if (value && typeof value === 'object') return value as Fields;
}

function offsetIn(value: unknown, id: string): number | null {
  const layout = fields(value);
  if (!layout || !(layout.turnIndexByKey instanceof Map) || !Array.isArray(layout.turnKeys) || !Array.isArray(layout.topOffsetsPx)) return null;
  const i = layout.turnIndexByKey.get(id);
  if (!Number.isInteger(i) || layout.turnKeys[i] !== id || layout.topOffsetsPx.length !== layout.turnKeys.length) return null;
  const y = layout.topOffsetsPx[i];
  return typeof y === 'number' && Number.isFinite(y) && y >= 0 ? y : null;
}

// Some ChatGPT builds keep virtual turn coordinates in an ancestor's React hook state.
// Only inspect the mounted message's ancestor chain and return one numeric coordinate.
function findOffset(element: HTMLElement, id: string): number | null {
  const name = Object.keys(element).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
  if (!name) return null;
  let fiber = fields(Reflect.get(element, name));
  for (let depth = 0; fiber && depth < 40; depth++, fiber = fields(fiber.return)) {
    let hook = fields(fiber.memoizedState);
    for (let n = 0; hook && n < 100; n++, hook = fields(hook.next)) {
      const state = hook.memoizedState;
      const candidates = Array.isArray(state) ? state.slice(0, 4) : [state, fields(state)?.current];
      for (const candidate of candidates) {
        const y = offsetIn(candidate, id);
        if (y !== null) return y;
      }
    }
  }
  return null;
}

export function installOffsetReader(): void {
  document.addEventListener(OFFSET_EVENT, event => {
    const el = event.target;
    const id: unknown = (event as CustomEvent).detail;
    if (!(el instanceof HTMLElement) || typeof id !== 'string' || id.length > 512) return;
    try {
      const y = findOffset(el, id);
      if (y !== null) el.dispatchEvent(new CustomEvent(OFFSET_RESULT_EVENT, { detail: y }));
    } catch { /* Layout internals can change between releases. */ }
  }, true);
}

export function virtualOffset(scroller: HTMLElement, id: string): number | null {
  const selector = '[data-chatgpt-search-unit-key], [data-message-author-role], [data-chatgpt-search-message-ids], [data-user-message-bubble]';
  const anchor = scroller.querySelector<HTMLElement>(selector);
  if (!anchor) return null;
  let offset: number | null = null;
  const receive = (event: Event) => {
    const y: unknown = (event as CustomEvent).detail;
    if (typeof y === 'number' && Number.isFinite(y) && y >= 0 && y <= scroller.scrollHeight) offset = y;
  };
  anchor.addEventListener(OFFSET_RESULT_EVENT, receive);
  try { anchor.dispatchEvent(new CustomEvent(OFFSET_EVENT, { detail: id })); }
  finally { anchor.removeEventListener(OFFSET_RESULT_EVENT, receive); }
  return offset;
}
