import { describe, it, expect, vi } from 'vitest';
import { createConvoy } from '../src/core/pipeline.js';
import { defineAgent } from '../src/core/agent.js';
import { defineTool } from '../src/core/tools.js';
import { memoryStore } from '../src/memory/memory.js';
import type { Hooks } from '../src/hooks/index.js';
import { scriptedProvider, routeDecision } from './helpers.js';

const support = defineAgent({ id: 'support', instructions: 'support', describe: 'support' });
const billing = defineAgent({
  id: 'billing',
  instructions: 'billing',
  describe: 'billing',
  tools: [
    defineTool({
      name: 'charge',
      description: 'charge a card',
      parameters: { type: 'object', properties: {} },
      execute: () => ({ ok: true }),
    }),
  ],
});

describe('createConvoy.run', () => {
  it('routes to an agent, returns its answer and persists the turn', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ agentId: 'support' })] }, // router
      { content: 'How can I help with your order?' }, // agent
    ]);
    const memory = memoryStore();
    const convoy = createConvoy({ agents: [support, billing], provider, memory });
    const res = await convoy.run({ message: 'help', sessionId: 'u1' });

    expect(res.outcome).toBe('agent');
    expect(res.agentId).toBe('support');
    expect(res.content).toBe('How can I help with your order?');

    const history = await memory.load('u1');
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history[1]).toMatchObject({ role: 'assistant', agentId: 'support' });
  });

  it('logs a missing capability via the hook and returns the canned message', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ missingCapability: 'translate text' })] },
    ]);
    const onMissingCapability = vi.fn();
    const hooks: Hooks = { onMissingCapability };
    const convoy = createConvoy({
      agents: [support],
      provider,
      hooks,
      messages: { missingCapability: 'Not yet, noted!' },
    });
    const res = await convoy.run({ message: 'translate this', sessionId: 'u2' });

    expect(res.outcome).toBe('missing');
    expect(res.content).toBe('Not yet, noted!');
    expect(onMissingCapability).toHaveBeenCalledWith(
      expect.objectContaining({ intent: 'translate text', message: 'translate this' }),
      expect.objectContaining({ sessionId: 'u2' }),
    );
  });

  it('answers chit-chat directly without invoking an agent', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ directReply: 'Hi!' })] }]);
    const convoy = createConvoy({ agents: [support], provider });
    const res = await convoy.run({ message: 'hello', sessionId: 'u3' });
    expect(res.outcome).toBe('direct');
    expect(res.content).toBe('Hi!');
  });

  it('streams non-agent replies (direct/missing) to onChunk too', async () => {
    const direct = scriptedProvider([{ toolCalls: [routeDecision({ directReply: 'Hey there!' })] }]);
    const convoy = createConvoy({ agents: [support], provider: direct });
    let streamed = '';
    const res = await convoy.run({ message: 'hi', sessionId: 'd1', onChunk: (t) => (streamed += t) });
    expect(res.outcome).toBe('direct');
    expect(streamed).toBe('Hey there!'); // would be '' before the fix

    const missing = scriptedProvider([{ toolCalls: [routeDecision({ missingCapability: 'x' })] }]);
    const convoy2 = createConvoy({
      agents: [support],
      provider: missing,
      messages: { missingCapability: 'Not yet!' },
    });
    let streamed2 = '';
    await convoy2.run({ message: 'do x', sessionId: 'd2', onChunk: (t) => (streamed2 += t) });
    expect(streamed2).toBe('Not yet!');
  });

  it('blocks an agent when authorize denies it', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ agentId: 'billing' })] }]);
    const hooks: Hooks = { authorize: () => ({ allowed: false, reason: 'Upgrade required.' }) };
    const convoy = createConvoy({ agents: [support, billing], provider, hooks });
    const res = await convoy.run({ message: 'charge me', sessionId: 'u4' });
    expect(res.outcome).toBe('blocked');
    expect(res.agentId).toBe('gate');
    expect(res.content).toContain('Upgrade required.');
  });

  it('forces a specific agent and bypasses the router', async () => {
    const provider = scriptedProvider([{ content: 'Forced billing reply.' }]);
    const convoy = createConvoy({ agents: [support, billing], provider });
    const res = await convoy.run({ message: 'do it', sessionId: 'u5', agent: 'billing' });
    expect(res.agentId).toBe('billing');
    expect(res.content).toBe('Forced billing reply.');
    // only the agent call happened — the router was skipped
    expect(provider.calls).toHaveLength(1);
  });

  it('returns an error for an unknown forced agent', async () => {
    const provider = scriptedProvider([{ content: 'unused' }]);
    const convoy = createConvoy({ agents: [support], provider });
    const res = await convoy.run({ message: 'x', sessionId: 'u6', agent: 'ghost' });
    expect(res.outcome).toBe('error');
    expect(res.content).toContain('ghost');
  });

  it('reports usage and cost to the onUsage hook', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ agentId: 'support' })] },
      { content: 'done', usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 } },
    ]);
    const onUsage = vi.fn();
    const convoy = createConvoy({
      agents: [support],
      provider,
      hooks: { onUsage },
      pricing: { 'mock-smart': { input: 1, output: 2 } }, // $/1M tokens
    });
    const res = await convoy.run({ message: 'help', sessionId: 'u7' });
    // 1000/1e6 * 1 + 500/1e6 * 2 = 0.001 + 0.001 = 0.002
    expect(res.costUsd).toBeCloseTo(0.002, 6);
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 1500 }),
      expect.closeTo(0.002, 6),
      expect.objectContaining({ agentId: 'support', model: 'mock-smart' }),
    );
  });

  it('delivers streamed text to the onChunk sugar', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ agentId: 'support' })] },
      { content: 'streamed answer' },
    ]);
    const convoy = createConvoy({ agents: [support], provider });
    let streamed = '';
    await convoy.run({ message: 'hi', sessionId: 'u9', onChunk: (t) => (streamed += t) });
    expect(streamed).toBe('streamed answer');
  });

  it('streams events in order: route, text, done', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ agentId: 'support' })] },
      { content: 'streamed' },
    ]);
    const convoy = createConvoy({ agents: [support], provider });
    const types: string[] = [];
    await convoy.run({ message: 'hi', sessionId: 'u8', onEvent: (e) => types.push(e.type) });
    expect(types[0]).toBe('route');
    expect(types).toContain('text');
    expect(types[types.length - 1]).toBe('done');
  });
});
