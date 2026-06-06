/**
 * Shared test helpers — no real network calls anywhere in the suite.
 */

import type { Provider } from '../src/providers/base.js';
import type { CompletionResult, ToolCall, Usage } from '../src/types.js';
import { zeroUsage } from '../src/types.js';

export interface ScriptStep {
  content?: string;
  toolCalls?: ToolCall[];
  usage?: Usage;
}

/**
 * A Provider whose every `stream`/`complete` call returns the next scripted
 * step (the last step repeats, so a no-tool final answer prevents loops).
 * Records each request for assertions.
 */
export function scriptedProvider(script: ScriptStep[]): Provider & {
  calls: { model: string; toolChoice: unknown }[];
} {
  let i = 0;
  const calls: { model: string; toolChoice: unknown }[] = [];
  const next = (): ScriptStep => script[Math.min(i++, script.length - 1)] ?? {};
  const usageOf = (s: ScriptStep): Usage =>
    s.usage ?? { promptTokens: 10, completionTokens: 5, totalTokens: 15 };

  return {
    name: 'mock',
    calls,
    resolveModel(alias) {
      if (alias === 'fast') return 'mock-fast';
      if (alias === 'smart') return 'mock-smart';
      return alias;
    },
    async *stream(req) {
      calls.push({ model: req.model, toolChoice: req.toolChoice });
      const s = next();
      if (s.content) yield { type: 'text', delta: s.content };
      for (const tc of s.toolCalls ?? []) yield { type: 'tool_call', toolCall: tc };
      yield {
        type: 'done',
        result: {
          content: s.content ?? '',
          toolCalls: s.toolCalls ?? [],
          usage: usageOf(s),
          model: req.model,
        },
      };
    },
    async complete(req): Promise<CompletionResult> {
      calls.push({ model: req.model, toolChoice: req.toolChoice });
      const s = next();
      return {
        content: s.content ?? '',
        toolCalls: s.toolCalls ?? [],
        usage: s.usage ?? zeroUsage(),
        model: req.model,
      };
    },
  };
}

/** A router decision as the forced `select_route` tool call. */
export function routeDecision(args: Record<string, unknown>): ToolCall {
  return { id: 'route-1', name: 'select_route', args };
}

/** A tool call to an agent tool. */
export function toolCall(name: string, args: Record<string, unknown> = {}, id = 't1'): ToolCall {
  return { id, name, args };
}
