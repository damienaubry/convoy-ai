import { describe, it, expect } from 'vitest';
import { openaiProvider } from '../src/providers/openai.js';
import { anthropicProvider } from '../src/providers/anthropic.js';
import { estimateCost } from '../src/providers/cost.js';
import { resolveProvider } from '../src/providers/resolve.js';
import type { ProviderStreamEvent, Message } from '../src/types.js';
import { scriptedProvider } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

async function collect(stream: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

// ── OpenAI ───────────────────────────────────────────────────────────────────

function fakeOpenAI(capture: { params?: any } = {}) {
  return {
    chat: {
      completions: {
        async create(params: any) {
          capture.params = params;
          if (params.stream) {
            return (async function* () {
              yield { choices: [{ delta: { content: 'Hel' } }] };
              yield { choices: [{ delta: { content: 'lo' } }] };
              yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'do', arguments: '{"x":' } }] } }] };
              yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] };
              yield { choices: [{ delta: {} }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } };
            })();
          }
          return {
            choices: [{ message: { content: 'Hi', tool_calls: [{ id: 'c1', function: { name: 'foo', arguments: '{"a":1}' } }] } }],
            usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 },
          };
        },
      },
    },
  };
}

describe('openaiProvider', () => {
  it('resolves fast/smart aliases and passes through concrete ids', () => {
    const p = openaiProvider({ client: fakeOpenAI() });
    expect(p.resolveModel('fast')).toBe('gpt-4o-mini');
    expect(p.resolveModel('smart')).toBe('gpt-4o');
    expect(p.resolveModel('gpt-4.1')).toBe('gpt-4.1');
  });

  it('normalizes a streamed completion (text, tool call, usage)', async () => {
    const p = openaiProvider({ client: fakeOpenAI() });
    const events = await collect(p.stream({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }));
    const text = events.filter((e) => e.type === 'text').map((e) => (e as any).delta).join('');
    expect(text).toBe('Hello');
    const done = events.find((e) => e.type === 'done') as any;
    expect(done.result.content).toBe('Hello');
    expect(done.result.toolCalls).toEqual([{ id: 'c1', name: 'do', args: { x: 1 } }]);
    expect(done.result.usage).toEqual({ promptTokens: 8, completionTokens: 3, totalTokens: 11 });
  });

  it('translates canonical messages into OpenAI wire format', async () => {
    const capture: { params?: any } = {};
    const p = openaiProvider({ client: fakeOpenAI(capture) });
    const messages: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'foo', args: { a: 1 } }] },
      { role: 'tool', content: 'result', toolCallId: 'c1', name: 'foo' },
    ];
    const res = await p.complete({ model: 'gpt-4o', system: 'SYS', messages });
    expect(res.content).toBe('Hi');
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'foo', args: { a: 1 } }]);
    const sent = capture.params.messages;
    expect(sent[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(sent[2].tool_calls[0]).toMatchObject({ id: 'c1', type: 'function', function: { name: 'foo' } });
    expect(sent[3]).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
  });
});

// ── Anthropic ────────────────────────────────────────────────────────────────

function fakeAnthropic(capture: { params?: any; streamParams?: any } = {}) {
  return {
    messages: {
      async create(params: any) {
        capture.params = params;
        return {
          content: [{ type: 'text', text: 'Hi' }, { type: 'tool_use', id: 'tu1', name: 'foo', input: { a: 1 } }],
          usage: { input_tokens: 5, output_tokens: 7 },
        };
      },
      stream(params: any) {
        capture.streamParams = params;
        const handlers: Record<string, (arg?: any) => void> = {};
        const final = new Promise((resolve) => {
          setTimeout(() => {
            handlers.text?.('Hel');
            handlers.text?.('lo');
            handlers.end?.();
            resolve({
              content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', id: 'tu1', name: 'go', input: { n: 2 } }],
              usage: { input_tokens: 3, output_tokens: 9 },
            });
          }, 0);
        });
        const obj: any = {
          on(ev: string, cb: (arg?: any) => void) {
            handlers[ev] = cb;
            return obj;
          },
          finalMessage: () => final,
        };
        return obj;
      },
    },
  };
}

describe('anthropicProvider', () => {
  it('resolves aliases to Claude models', () => {
    const p = anthropicProvider({ client: fakeAnthropic() });
    expect(p.resolveModel('fast')).toBe('claude-haiku-4-5');
    expect(p.resolveModel('smart')).toBe('claude-sonnet-4-6');
  });

  it('normalizes a non-streamed completion and usage', async () => {
    const p = anthropicProvider({ client: fakeAnthropic() });
    const res = await p.complete({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('Hi');
    expect(res.toolCalls).toEqual([{ id: 'tu1', name: 'foo', args: { a: 1 } }]);
    expect(res.usage).toEqual({ promptTokens: 5, completionTokens: 7, totalTokens: 12 });
  });

  it('translates system, tool calls and tool results into Anthropic blocks', async () => {
    const capture: { params?: any } = {};
    const p = anthropicProvider({ client: fakeAnthropic(capture) });
    const messages: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', toolCalls: [{ id: 'c1', name: 'foo', args: { a: 1 } }] },
      { role: 'tool', content: 'res', toolCallId: 'c1' },
    ];
    await p.complete({ model: 'claude-sonnet-4-6', system: 'SYS', messages });
    expect(capture.params.system).toBe('SYS');
    const sent = capture.params.messages;
    const assistant = sent.find((m: any) => m.role === 'assistant');
    expect(assistant.content).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'c1', name: 'foo', input: { a: 1 } },
    ]);
    const toolResult = sent[sent.length - 1];
    expect(toolResult.role).toBe('user');
    expect(toolResult.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: 'res' });
  });

  it('normalizes a streamed completion', async () => {
    const p = anthropicProvider({ client: fakeAnthropic() });
    const events = await collect(p.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }));
    const text = events.filter((e) => e.type === 'text').map((e) => (e as any).delta).join('');
    expect(text).toBe('Hello');
    const done = events.find((e) => e.type === 'done') as any;
    expect(done.result.toolCalls).toEqual([{ id: 'tu1', name: 'go', args: { n: 2 } }]);
    expect(done.result.usage).toEqual({ promptTokens: 3, completionTokens: 9, totalTokens: 12 });
  });
});

// ── Cost ─────────────────────────────────────────────────────────────────────

describe('estimateCost', () => {
  it('computes USD from usage and a pricing table', () => {
    const cost = estimateCost(
      'gpt-4o',
      { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 },
      { 'gpt-4o': { input: 2.5, output: 10 } },
    );
    expect(cost).toBeCloseTo(2.5 + 5, 6);
  });

  it('returns null for an unknown model instead of mispricing', () => {
    expect(estimateCost('mystery', { promptTokens: 10, completionTokens: 10, totalTokens: 20 }, {})).toBeNull();
  });
});

// ── Provider resolution ───────────────────────────────────────────────────────

describe('resolveProvider', () => {
  it('resolves the string shorthands to their providers', () => {
    expect(resolveProvider('openai').name).toBe('openai');
    expect(resolveProvider('anthropic').name).toBe('anthropic');
  });

  it('passes a Provider instance through unchanged', () => {
    const p = scriptedProvider([{ content: 'x' }]);
    expect(resolveProvider(p)).toBe(p);
  });

  it('throws on an unknown provider name', () => {
    // @ts-expect-error — exercising the runtime guard with an invalid name
    expect(() => resolveProvider('grok')).toThrow(/Unknown provider/);
  });
});
