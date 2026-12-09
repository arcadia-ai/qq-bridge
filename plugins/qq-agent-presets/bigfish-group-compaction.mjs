import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { archiveText, attemptHasOutput, fitsSummaryInput, GROUP_PRESSURE_RATIO, isQqGroup, selectGroupHead } from './group-context-archive-core.mjs';

const modules = process.env.DSH_INSTALL_MODULES || fileURLToPath(new URL('../../../runtime/node_modules/', import.meta.url));
const resolve = createRequire(path.join(modules, '__bigfish_compaction__.cjs')).resolve;
const load = name => import(pathToFileURL(resolve(`@deepseek-ai/${name}`)).href);
const { BasicCompactionEngine } = await load('dsh-compaction-basic');
const { isCompactCheckpointSource, toolPairingBalancedBefore } = await load('dsh-compaction');
// Cordis exposes services through proxies, so keep session-local guards outside the service object.
const activeTurns = new WeakMap();
const retainedTail = new WeakSet();

export default class BigfishGroupCompaction extends BasicCompactionEngine {
  constructor(ctx, config) {
    super(ctx, config);
    console.info('bigfish-context-archive loaded');
    ctx.on('session/event', (session, event) => {
      if (!isQqGroup(session.id)) return;
      if (event.type === 'turn/start') activeTurns.set(session, { blocked: false, retried: false });
      if (event.type === 'turn/end') activeTurns.delete(session);
      const turn = activeTurns.get(session);
      if (turn && (['assistant/message', 'tool/call'].includes(event.type)
        || (event.type === 'assistant/attempt' && attemptHasOutput(event.data.stream)))) turn.blocked = true;
    });
  }

  async compactIfNeeded(agent, trigger, signal) {
    const { session } = agent;
    if (!isQqGroup(session.id)) return super.compactIfNeeded(agent, trigger, signal);
    if (trigger === 'context-overflow') {
      const turn = activeTurns.get(session);
      if (!turn || turn.blocked || turn.retried || signal.aborted) return null;
      turn.retried = true;
      // Native recovery only retries after the replacement has advanced. It never replays the whole turn.
      return super.compactIfNeeded(agent, trigger, signal);
    }

    const { provider, model, maxTokens } = session.requestHeader()?.config ?? {};
    if (!provider || !model || signal.aborted) return null;
    const info = await this.ctx.llm.resolveModelInfo(provider, model, signal);
    const window = info.context?.contextWindow;
    if (!Number.isFinite(window)) return super.compactIfNeeded(agent, trigger, signal);
    const limit = Math.min(window * GROUP_PRESSURE_RATIO, window - (maxTokens ?? info.defaultMaxTokens ?? 0) - 65_536);
    const meter = this.ctx.tokenMeter;
    if (limit <= 0 || meter.measure(session).totalTokens < limit || signal.aborted) return null;
    this.ctx.get('toolResultPruner')?.pruneSession(session);
    const measured = meter.measure(session);
    if (measured.totalTokens < limit) return null;
    const isSystem = session.eventAt(measured.nodes[0]?.seq)?.type === 'system/message';
    const range = selectGroupHead(measured.nodes, isSystem, seq => toolPairingBalancedBefore(session, seq));
    if (!range) return null;
    retainedTail.add(session);
    try { return await this.compactRegion(range.start, range.end, agent, signal); }
    finally { retainedTail.delete(session); }
  }

  async summarize(input, agent, signal) {
    const { session } = agent;
    if (!isQqGroup(session.id)) return super.summarize(input, agent, signal);
    const { provider, model } = session.requestHeader()?.config ?? agent.options;
    signal?.throwIfAborted();
    let reason = 'packet-budget';
    if (fitsSummaryInput(input, msg => this.ctx.tokenMeter.estimateMessage(msg), 220_000)) {
      try {
        const deadline = AbortSignal.timeout(25_000);
        const result = await super.summarize(input, agent, signal ? AbortSignal.any([signal, deadline]) : deadline);
        signal?.throwIfAborted();
        // Avoid a runaway summary that immediately consumes the recovered window.
        const chars = result.summary.reduce((size, block) => size + block.text.length, 0);
        if (chars <= 16_000 && chars + 300 < input.messages.reduce((n, m) => n + (m.content ?? []).reduce((size, b) => size + (b.text?.length ?? 0) + (b.type === 'image' ? 800 : 0), 0), 0)) return result;
        reason = 'summary-not-small-enough';
      } catch (error) {
        signal?.throwIfAborted();
        reason = /^[A-Z_]{1,64}$/.test(error?.code ?? '') ? error.code : 'summary-failed';
      }
    }
    if (!provider || !model) throw Error('Archive requires a resolved DSH model route');
    const text = archiveText(input.messages, isCompactCheckpointSource, !retainedTail.has(session));
    console.info(`bigfish-context-archive checkpoint mode=local cause=${reason} messages=${input.messages.length}`);
    return { summary: [{ type: 'text', text }], provider, model };
  }
}
