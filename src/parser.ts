import type { ConversationIndex, MessageRef, TimelineRef } from './types';

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageText(message: RecordValue): string {
  const content = record(message.content) ? message.content : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const texts = parts.flatMap((part: unknown): string[] => {
    if (typeof part === 'string') return [part];
    if (!record(part)) return [];
    if (typeof part.text === 'string') return [part.text];
    if (part.content_type === 'image_asset_pointer') return ['[图片]'];
    if (String(part.content_type ?? '').includes('audio')) return ['[语音]'];
    return [];
  });
  if (!texts.length && typeof content.text === 'string') texts.push(content.text);
  const metadata = record(message.metadata) ? message.metadata : {};
  const attachments = Array.isArray(metadata.attachments) ? metadata.attachments : [];
  if (!texts.some(t => t.trim())) {
    for (const a of attachments) {
      if (record(a) && typeof a.name === 'string') texts.push(`[附件：${a.name}]`);
    }
  }
  // Bound the bridge payload; never include asset URLs, metadata, or assistant bodies.
  return texts.join('\n').trim().slice(0, 16_000) || '（附件消息）';
}

export interface HistoryPage {
  index: ConversationIndex;
  before: string | null;
  atStart: boolean;
  reachesLatest: boolean;
  hasNext?: boolean;
}

export function parseHistoryPage(value: unknown, expectedId: string): HistoryPage | null {
  if (!record(value)) return null;
  const data = record(value.data) ? value.data : record(value.conversation) ? value.conversation : value;
  if (!Array.isArray(data.messages) || data.mapping != null || !record(data.page_info)) return null;
  const id = data.conversation_id ?? data.id;
  if (id != null && id !== expectedId) return null;
  if (data.current_node != null && !validId(data.current_node)) return null;
  const info = data.page_info;
  if (typeof info.has_previous_page !== 'boolean' ||
      (info.has_next_page !== undefined && typeof info.has_next_page !== 'boolean')) return null;
  const before = info.has_previous_page && typeof info.start_cursor === 'string' &&
    info.start_cursor.trim() && info.start_cursor.length <= 4096 ? info.start_cursor : null;
  const partial = data.is_partial === true || data.has_more === true || data.has_more_messages === true;
  const reachesLatest = info.has_next_page !== true && !partial;
  const atStart = !info.has_previous_page && !partial;
  const index = indexMessages(data.messages, expectedId, typeof data.current_node === 'string' ? data.current_node : null, atStart && reachesLatest);
  return index ? { index, before, atStart, reachesLatest, hasNext: info.has_next_page } : null;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

/** Reject unknown schemas rather than guessing the selected branch. */
export function parseConversation(value: unknown, expectedId: string): ConversationIndex | null {
  if (!record(value)) return null;
  const page = parseHistoryPage(value, expectedId);
  if (page) return page.index;
  let data = value;
  if (!record(data.mapping)) {
    if (record(data.conversation)) data = data.conversation;
    else if (record(data.data)) data = data.data;
  }
  if (!record(data.mapping) || !validId(data.current_node)) return null;
  const providedId = data.conversation_id ?? data.id;
  if (providedId != null && providedId !== expectedId) return null;
  const mapping = data.mapping;
  const chain: RecordValue[] = [];
  const visited = new Set<string>();
  let cursor: unknown = data.current_node;
  let complete = true;
  while (typeof cursor === 'string') {
    if (visited.size >= 100_001 || visited.has(cursor) || !record(mapping[cursor])) return null;
    visited.add(cursor);
    const node = mapping[cursor] as RecordValue;
    chain.push(node);
    if (node.parent != null && typeof node.parent !== 'string') return null;
    cursor = node.parent;
  }
  if (!chain.length) return null;
  if (data.has_more === true || data.is_partial === true || data.has_more_messages === true) complete = false;
  if (record(data.page_info) && (data.page_info.has_previous_page || data.page_info.has_next_page)) complete = false;
  const ordered = chain.reverse().flatMap(node => record(node.message) ? [{ ...node.message, id: node.message.id ?? node.id }] : []);
  return indexMessages(ordered, expectedId, data.current_node, complete);
}

function indexMessages(ordered: unknown[], expectedId: string, branchId: string | null, complete: boolean): ConversationIndex | null {
  if (ordered.length > 100_000) return null;
  const messages: MessageRef[] = [];
  const timeline: TimelineRef[] = [];
  const ids = new Set<string>();
  let userId: string | null = null;
  for (const message of ordered) {
    if (!record(message) || !record(message.author) || typeof message.author.role !== 'string') return null;
    const id = message.id;
    if (!validId(id) || ids.has(id)) return null;
    ids.add(id);
    if (message.author.role === 'user') {
      if (messages.length >= 50_000) return null;
      userId = id;
      messages.push({ id, text: messageText(message), order: messages.length, source: 'data' });
    }
    timeline.push({ id, userId });
  }
  return {
    conversationId: expectedId, branchId,
    completeness: complete ? 'complete' : 'partial', messages, timeline,
  };
}

/** Validate the untrusted cross-world event again in the isolated content script. */
export function validateIndex(value: unknown, expectedId: string): value is ConversationIndex {
  if (!record(value) || value.conversationId !== expectedId ||
      !(value.branchId === null || validId(value.branchId)) ||
      !(value.completeness === 'complete' || value.completeness === 'partial') ||
      !Array.isArray(value.messages) || value.messages.length > 50_000 ||
      !Array.isArray(value.timeline) || value.timeline.length > 100_000) return false;
  const ids = new Set<string>();
  for (const [order, m] of value.messages.entries()) {
    if (!record(m) || !validId(m.id) || ids.has(m.id) ||
        typeof m.text !== 'string' || m.text.length > 16_000 || m.order !== order || m.source !== 'data') return false;
    ids.add(m.id);
  }
  const seen = new Set<string>();
  let owner: string | null = null;
  let order = 0;
  for (const t of value.timeline) {
    if (!record(t) || !validId(t.id) || seen.has(t.id)) return false;
    seen.add(t.id);
    if (ids.has(t.id)) {
      if (value.messages[order++]?.id !== t.id) return false;
      owner = t.id;
    }
    if (t.userId !== owner) return false;
  }
  return order === value.messages.length;
}
