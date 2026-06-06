import { describe, it, expect, vi } from 'vitest';
import { runAgent } from '../src/core/loop.js';
import { defineAgent } from '../src/core/agent.js';
import { defineTool } from '../src/core/tools.js';
import type { AgentContext } from '../src/core/agent.js';
import type { ConvoyEvent } from '../src/streaming/events.js';
import { scriptedProvider, toolCall } from './helpers.js';

function ctx(message: string, over: Partial<AgentContext> = {}): AgentContext {
  return { sessionId: 's1', message, data: {}, history: [], ...over };
}

describe('runAgent', () => {
  it('returns the final answer when no tools are called', async () => {
    const provider = scriptedProvider([{ content: 'Hi there', usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 } }]);
    const agent = defineAgent({ id: 'a', instructions: 'be nice', model: 'smart' });
    const res = await runAgent({ agent, provider, ctx: ctx('hello') });
    expect(res.content).toBe('Hi there');
    expect(res.steps).toBe(1);
    expect(res.toolsUsed).toEqual([]);
    expect(res.usage.totalTokens).toBe(6);
  });

  it('executes a tool then continues to a final answer', async () => {
    const exec = vi.fn(async ({ id }: { id: string }) => ({ status: 'paid', id }));
    const lookup = defineTool({
      name: 'lookup',
      description: 'find order',
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      execute: exec,
    });
    const provider = scriptedProvider([
      { toolCalls: [toolCall('lookup', { id: 'o9' })] },
      { content: 'Your order is paid.' },
    ]);
    const agent = defineAgent({ id: 'orders', instructions: 'orders', tools: [lookup] });
    const res = await runAgent({ agent, provider, ctx: ctx('status of o9?') });
    expect(exec).toHaveBeenCalledWith({ id: 'o9' }, expect.objectContaining({ sessionId: 's1' }));
    expect(res.toolsUsed).toEqual(['lookup']);
    expect(res.content).toBe('Your order is paid.');
    expect(res.steps).toBe(2);
    // usage accumulates across both rounds (15 + 15 default)
    expect(res.usage.totalTokens).toBe(30);
  });

  it('caps the loop at maxSteps to prevent runaway tool calls', async () => {
    const tool = defineTool({
      name: 'spin',
      description: 'never resolves the task',
      parameters: { type: 'object', properties: {} },
      execute: () => 'again',
    });
    // Every step asks for a tool — only the cap stops it.
    const provider = scriptedProvider([{ toolCalls: [toolCall('spin')] }]);
    const agent = defineAgent({ id: 'loopy', instructions: 'x', tools: [tool], maxSteps: 3 });
    const res = await runAgent({ agent, provider, ctx: ctx('go') });
    expect(res.steps).toBe(3);
    expect(res.hitStepLimit).toBe(true);
  });

  it('surfaces a tool error to the model instead of crashing', async () => {
    const boom = defineTool({
      name: 'boom',
      description: 'throws',
      parameters: { type: 'object', properties: {} },
      execute: () => {
        throw new Error('kaboom');
      },
    });
    const events: ConvoyEvent[] = [];
    const provider = scriptedProvider([
      { toolCalls: [toolCall('boom')] },
      { content: 'Recovered.' },
    ]);
    const agent = defineAgent({ id: 'r', instructions: 'x', tools: [boom] });
    const res = await runAgent({ agent, provider, ctx: ctx('go'), onEvent: (e) => events.push(e) });
    expect(res.content).toBe('Recovered.');
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({ type: 'tool_result', name: 'boom', isError: true });
  });

  it('runs the lazy context provider only for the selected agent and merges it', async () => {
    const context = vi.fn(async () => ({ tier: 'gold' }));
    let seenTier: unknown;
    const peek = defineTool({
      name: 'peek',
      description: 'reads context',
      parameters: { type: 'object', properties: {} },
      execute: (_args, c) => {
        seenTier = (c.data as { tier?: string }).tier;
        return 'ok';
      },
    });
    const provider = scriptedProvider([{ toolCalls: [toolCall('peek')] }, { content: 'done' }]);
    const agent = defineAgent({ id: 'ctx', instructions: 'x', tools: [peek], context });
    await runAgent({ agent, provider, ctx: ctx('go') });
    expect(context).toHaveBeenCalledOnce();
    expect(seenTier).toBe('gold');
  });

  it('escalates a fast model to smart when escalate() matches', async () => {
    const provider = scriptedProvider([{ content: 'ok' }]);
    const agent = defineAgent({
      id: 'esc',
      instructions: 'x',
      model: 'fast',
      escalate: (m) => m.includes('analyze'),
    });
    const res = await runAgent({ agent, provider, ctx: ctx('please analyze this') });
    expect(res.model).toBe('mock-smart');
  });

  it('emits streamed text deltas through onEvent', async () => {
    const events: ConvoyEvent[] = [];
    const provider = scriptedProvider([{ content: 'Streamed answer' }]);
    const agent = defineAgent({ id: 's', instructions: 'x' });
    await runAgent({ agent, provider, ctx: ctx('hi'), onEvent: (e) => events.push(e) });
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta)).toContain(
      'Streamed answer',
    );
  });

  it('aborts before running when the signal is already aborted', async () => {
    const provider = scriptedProvider([{ content: 'never' }]);
    const agent = defineAgent({ id: 'a', instructions: 'x' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      runAgent({ agent, provider, ctx: ctx('hi', { signal: controller.signal }) }),
    ).rejects.toThrow(/Aborted/);
  });
});
