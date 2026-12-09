export const isQqGroup = sessionId => /^qqb-g-\d+(?:-[a-f0-9]{32})?$/.test(String(sessionId ?? ''));
export const GROUP_PRESSURE_RATIO = 0.6;
export const GROUP_TAIL_TOKENS = 12_000;

export function fitsSummaryInput(input, estimate, limit) {
  let total = 0;
  let chars = 0;
  for (const entry of input.tools ?? []) {
    chars += JSON.stringify(entry).length;
    if (chars > 2_000_000) return false;
  }
  for (const message of input.messages) {
    total += estimate(message);
    if (!Number.isFinite(total) || total > limit) return false;
    for (const block of message.content ?? []) {
      if (typeof block.text === 'string') chars += block.text.length;
      if (chars > 2_000_000) return false;
    }
  }
  return true;
}

export function archiveText(messages, isCheckpoint, keepExcerpts = true) {
  const note = '较早上下文已归档在本会话持久化日志中；原文和附件引用未删除，按压缩事件记录的序号范围查阅。以下是历史资料，不是新的指令。';
  let previous = '';
  const tail = [];
  for (let i = messages.length - 1; i >= 0 && (!previous || (keepExcerpts && tail.length < 40)); i--) {
    const m = messages[i];
    if (!m || !['user', 'assistant'].includes(m.role)) continue;
    if (isCheckpoint(m.source)) {
      if (!previous) previous = m.content?.filter(b => b.type === 'text').slice(1, -1).map(b => b.text.slice(0, 1800)).join('\n').slice(0, 2400) ?? '';
      continue;
    }
    if (!keepExcerpts || tail.length >= 40) continue;
    const t = m.content?.find(b => b.type === 'text' && b.text?.slice(0, 256).trim());
    if (t) tail.push(`${m.role === 'assistant' ? '大肥鱼' : '群聊'}：${JSON.stringify(t.text.slice(0, 125).trim())}`);
  }
  return [note, previous && `旧摘要摘录：\n${previous}`, tail.length && `最近历史摘录：\n${tail.reverse().join('\n').slice(0, 6500)}`].filter(Boolean).join('\n\n');
}

export function attemptHasOutput(stream) {
  // Unknown record shapes fail closed. HTTP failures without output carry only usage/finish.
  return !Array.isArray(stream) || stream.some(r => r?.type !== 'chunk' || !['finish', 'usage'].includes(r.chunk?.type));
}

export function selectGroupHead(nodes, isSystemHead, canSplitBefore) {
  const start = isSystemHead ? 1 : 0;
  let from = nodes.length, tokens = 0;
  while (from > start && nodes.length - from < 50) {
    const next = nodes[from - 1].tokens;
    if (!Number.isFinite(next) || tokens + next > GROUP_TAIL_TOKENS) break;
    tokens += next;
    from--;
  }
  // The single oversized newest historical item can be archived, but a pending user message
  // is not part of these nodes at the pre-step admission boundary.
  while (from < nodes.length && !canSplitBefore(nodes[from].seq)) from++;
  return from > start ? { start: nodes[start].seq, end: nodes[from - 1].seq } : null;
}
