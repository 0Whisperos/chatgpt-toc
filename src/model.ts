import { type ConversationIndex, type MessageRef } from './types';

export function emptyIndex(conversationId: string): ConversationIndex {
  return { conversationId, branchId: null, completeness: 'partial', messages: [], timeline: [] };
}

// Published message arrays are immutable. A viewport refresh can reuse the
// lookup without holding on to old conversations or their DOM nodes.
const positions = new WeakMap<MessageRef[], Map<string, number>>();

function positionsOf(messages: MessageRef[]): Map<string, number> {
  let lookup = positions.get(messages);
  if (!lookup) {
    lookup = new Map();
    for (let i = 0; i < messages.length; i++) lookup.set(messages[i].id, i);
    positions.set(messages, lookup);
  }
  return lookup;
}

function plainMessage(item: MessageRef, order: number): MessageRef {
  // Incoming DomMessage objects also contain element and turn references.
  return { id: item.id, text: item.text, order, source: item.source };
}

const attachment = '（附件消息）';

function initialMessages(incoming: MessageRef[]): MessageRef[] {
  const messages: MessageRef[] = [];
  const lookup = new Map<string, number>();
  for (const item of incoming) {
    const existing = lookup.get(item.id);
    if (existing !== undefined) {
      if (item.text !== attachment) messages[existing].text = item.text;
      continue;
    }
    lookup.set(item.id, messages.length);
    messages.push(plainMessage(item, messages.length));
  }
  positions.set(messages, lookup);
  return messages;
}

/** Merge one rendered window without removing messages unmounted by virtualization. */
export function mergeDom(index: ConversationIndex, incoming: MessageRef[], direction: 'up' | 'down' = 'down'): ConversationIndex {
  if (!incoming.length) return index;
  if (!index.messages.length) return { ...index, messages: initialMessages(incoming) };
  const known = positionsOf(index.messages);
  let keep = index.messages.length;

  // An edited branch has a known prefix followed by replacement user IDs. Drop
  // the old suffix rather than presenting siblings as a single conversation.
  if (index.completeness === 'complete' || index.branchId !== null) {
    let previous = -1;
    for (const item of incoming) {
      const position = known.get(item.id);
      if (position != null) {
        previous = position;
      } else if (previous >= 0 && previous < keep - 1) {
        keep = previous + 1;
        break;
      }
    }
    // With no surviving anchor we cannot prove this is still the same branch.
    if (previous < 0) keep = 0;
  }

  // Batch each run of new IDs before its next known anchor. A trailing run
  // follows the previous anchor, even if later messages are unmounted.
  const changes = new Map<string, MessageRef>();
  const insertions = new Map<number, MessageRef[]>();
  let pending: MessageRef[] = [];
  let after = direction === 'up' ? 0 : keep;
  const flush = (at: number) => {
    if (!pending.length) return;
    const queued = insertions.get(at);
    if (queued) {
      for (const item of pending) queued.push(item);
    } else insertions.set(at, pending);
    pending = [];
  };
  for (const item of incoming) {
    const position = known.get(item.id);
    const updated = changes.get(item.id);
    if (position !== undefined && position < keep) {
      flush(position);
      after = position + 1;
      const old = updated ?? index.messages[position];
      if (item.text !== attachment && item.text !== old.text) {
        changes.set(item.id, { ...old, text: item.text });
      }
    } else if (updated) {
      if (item.text !== attachment) updated.text = item.text;
    } else {
      const added = plainMessage(item, -1);
      changes.set(item.id, added);
      pending.push(added);
    }
  }
  if (!changes.size) return index;
  flush(after);
  const messages: MessageRef[] = [];
  for (let i = 0; i <= keep; i++) {
    const added = insertions.get(i);
    if (added) {
      for (const item of added) {
        item.order = messages.length;
        messages.push(item);
      }
    }
    if (i === keep) break;
    const old = index.messages[i];
    const item = changes.get(old.id) ?? old;
    messages.push(item.order === messages.length ? item : plainMessage(item, messages.length));
  }
  if (keep === index.messages.length) return { ...index, messages };
  const ids = positionsOf(messages);
  const timeline = index.timeline.filter(t => t.userId === null || ids.has(t.userId));
  return { ...index, messages, timeline, completeness: 'partial', branchId: null };
}

export function windowRange(count: number, scrollTop: number, height: number, rowHeight = 38): [number, number] {
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 5);
  return [Math.min(start, count), Math.min(count, Math.ceil((scrollTop + height) / rowHeight) + 5)];
}
