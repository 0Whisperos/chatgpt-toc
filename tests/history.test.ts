import { afterEach, describe, expect, it, vi } from 'vitest';
import { installHistoryReader, loadHistory } from '../src/history';
import { validateIndex } from '../src/parser';
import type { ConversationIndex } from '../src/types';

function page(ids: string[], before: string | null, hasNext = true, branch = 'leaf') {
  return {
    conversation_id: 'abc', current_node: branch,
    messages: ids.map(id => ({
      id, author: { role: id.startsWith('u') ? 'user' : 'assistant' }, content: { parts: [id] },
    })),
    page_info: { has_next_page: hasNext, has_previous_page: before !== null, start_cursor: before },
  };
}

const latest = page(['a3', 'u4', 'a4'], 'middle', false);
const earlier = page(['u2', 'a2', 'u3'], 'first');
const first = page(['u1', 'a1'], null);
const ids = (index: ConversationIndex | null) => index?.messages.map(m => m.id);

function setup(...responses: unknown[]) {
  const requests: (string | null)[] = [];
  const fetch = async (url: URL) => {
    requests.push(url.searchParams.get('before'));
    const response = responses.shift();
    return response ? Response.json(response) : new Response(null, { status: 503 });
  };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { fetch }));
  vi.stubGlobal('location', new URL('https://localhost/c/abc'));
  const reader = installHistoryReader(() => null);
  const progress: string[][] = [];
  const load = (controller = new AbortController()) =>
    loadHistory('abc', controller.signal, index => progress.push(ids(index)!));
  return { reader, requests, progress, load };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('history backfill', () => {
  it('reuses the observed page, fixes split turns, and resumes a failed request', async () => {
    const { reader, requests, progress, load } = setup(earlier, null, first);
    reader.observe(latest, 'abc', null, null);
    expect(requests).toEqual([]);
    expect(await load()).toBeNull();
    expect(requests).toEqual(['middle', 'first']);
    expect(progress).toEqual([['u2', 'u3', 'u4']]);
    expect(reader.index?.timeline.find(t => t.id === 'a3')?.userId).toBe('u3');
    const result = await load();
    expect(requests).toEqual(['middle', 'first', 'first']);
    expect(ids(result)).toEqual(['u1', 'u2', 'u3', 'u4']);
    expect(result?.completeness).toBe('complete');
    expect(validateIndex(result, 'abc')).toBe(true);
  });

  it('retains a verified page with a cyclic cursor and requires the same IDs when retrying', async () => {
    const bad = page(['u2', 'a2', 'u3'], 'middle');
    const { reader, requests, load } = setup(bad, page(['u9'], 'first'), earlier, first);
    reader.observe(latest, 'abc', null, null);
    expect(await load()).toBeNull();
    expect(ids(reader.index)).toEqual(['u2', 'u3', 'u4']);
    expect(await load()).toBeNull();
    expect(ids(await load())).toEqual(['u1', 'u2', 'u3', 'u4']);
    expect(requests).toEqual(['middle', 'middle', 'middle', 'first']);
  });

  it('requires a matching cursor, anchor, conversation and branch, and ignores known navigation slices', () => {
    const { reader, requests } = setup();
    const anchor = reader.observe(latest, 'abc', null, null);
    expect(reader.observe(first, 'abc', 'first', anchor)).toBeNull();
    expect(reader.observe({ ...earlier, conversation_id: 'other' }, 'abc', 'middle', anchor)).toBeNull();
    expect(reader.observe({ ...earlier, current_node: 'other' }, 'abc', 'middle', anchor)).toBeNull();
    expect(reader.observe(page(['u1', 'u4', 'a3'], null), 'abc', 'middle', anchor)).toBeNull();
    const partial = reader.observe(earlier, 'abc', 'middle', anchor);
    expect(reader.observe(first, 'abc', 'first', anchor)).toBeNull();
    expect(reader.observe(page(['u3', 'a3'], 'unknown'), 'abc', null, null)).toBeNull();
    expect(reader.observe(latest, 'abc', null, null)).toBeNull();
    expect(reader.index).toBe(partial);
    expect(reader.before).toBe('first');
    const done = reader.observe(first, 'abc', 'first', partial);
    expect(done?.completeness).toBe('complete');
    expect(reader.observe(latest, 'abc', null, null)).toBeNull();
    expect(reader.index).toBe(done);
    expect(requests).toEqual([]);
    reader.reset();
    expect(reader.index).toBeNull();
    expect(reader.before).toBeNull();
  });

  it('drops an in-flight result if the selected branch changes', async () => {
    const { reader, load, progress } = setup(earlier);
    reader.observe(latest, 'abc', null, null);
    const pending = load();
    reader.observe(page(['u5'], 'different', false, 'other'), 'abc', null, null);
    expect(await pending).toBeNull();
    expect(progress).toEqual([]);
    expect(ids(reader.index)).toEqual(['u5']);
  });

  it('continues when a passive request wins the race for the same cursor', async () => {
    const { reader, requests, load } = setup(earlier, first);
    const anchor = reader.observe(latest, 'abc', null, null);
    const pending = load();
    expect(requests).toEqual(['middle']);
    expect(ids(reader.observe(earlier, 'abc', 'middle', anchor))).toEqual(['u2', 'u3', 'u4']);
    expect(ids(await pending)).toEqual(['u1', 'u2', 'u3', 'u4']);
    expect(requests).toEqual(['middle', 'first']);
  });

  it('starts from a missing snapshot and stops on cancellation without dropping progress', async () => {
    const { reader, requests, load } = setup(latest, earlier, first);
    const controller = new AbortController();
    const result = await loadHistory('abc', controller.signal, index => {
      if (index.messages.length === 3) controller.abort();
    });
    expect(result).toBeNull();
    expect(requests).toEqual([null, 'middle']);
    expect(reader.before).toBe('first');
    expect(ids(await load())).toEqual(['u1', 'u2', 'u3', 'u4']);
  });
});
