import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveText, attemptHasOutput, fitsSummaryInput, isQqGroup, selectGroupHead } from '../plugins/qq-agent-presets/group-context-archive-core.mjs';

test('matches only the bridge group-session format', () => {
  assert.ok(isQqGroup('qqb-g-123'));
  assert.ok(isQqGroup(`qqb-g-123-${'a'.repeat(32)}`));
  assert.ok(!isQqGroup('qqb-p-123'));
  assert.ok(!isQqGroup('web-session-123'));
});

test('the local checkpoint bounds quoted history, retains an old summary, and omits tool output', () => {
  const msg = (role, text, source) => ({ role, content: [{ type: 'text', text }], source });
  const result = archiveText([
    msg('system', 'private system content'),
    { role: 'user', source: 'checkpoint', content: [{ type: 'text', text: '<head>' }, { type: 'text', text: 'saved summary' }, { type: 'text', text: '<end>' }] },
    msg('tool', 'hidden tool output'),
    ...Array.from({ length: 60 }, (_, i) => msg('user', `line${i}:${'x'.repeat(550)}`)),
  ], s => s === 'checkpoint');
  assert.match(result, /saved summary/);
  assert.match(result, /line59/);
  assert.doesNotMatch(result, /line0:|hidden tool output|private system content/);
  assert.ok(result.length < 7000);
});

test('a large packet is refused even if the estimator undercounts', () => {
  const message = text => ({ role: 'user', content: [{ type: 'text', text }] });
  assert.ok(fitsSummaryInput({ messages: [message('ok')] }, () => 10, 100));
  assert.ok(!fitsSummaryInput({ messages: [message('a'.repeat(2_000_001))] }, () => 10, 100));
  assert.ok(!fitsSummaryInput({ messages: [message('ok')] }, () => 10001, 100));
});

test('only an empty provider failure is eligible for same-step retry', () => {
  assert.equal(attemptHasOutput([{ type: 'chunk', chunk: { type: 'finish' } }]), false);
  assert.equal(attemptHasOutput([{ type: 'text-chunks', texts: ['visible'] }]), true);
  assert.equal(attemptHasOutput([{ type: 'chunk', chunk: { type: 'block-start', blockType: 'tool-call' } }]), true);
  assert.equal(attemptHasOutput(null), true);
});

test('range preserves the leading system instruction and refuses an unsafe tool boundary', () => {
  const p = [100, 5000, 5000, 5000].map((tokens, seq) => ({ tokens, seq }));
  assert.deepEqual(selectGroupHead(p, true, () => true), { start: 1, end: 1 });
  assert.deepEqual(selectGroupHead(p, true, seq => seq !== 2), { start: 1, end: 2 });
  const largest = [{ seq: 0, tokens: 1 }, { seq: 1, tokens: 32000 }];
  assert.deepEqual(selectGroupHead(largest, true, () => true), { start: 1, end: 1 });
});
