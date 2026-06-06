/**
 * Convoy — Anthropic provider.
 *
 * Translates the canonical (OpenAI-shaped) request into Anthropic's Messages
 * API: the system prompt becomes a top-level param, tool results become
 * `tool_result` blocks inside a user message, and assistant tool calls become
 * `tool_use` blocks. `@anthropic-ai/sdk` is an optional peer dependency,
 * imported lazily on first use.
 */

import type {
  CompletionRequest,
  CompletionResult,
  Message,
  ProviderStreamEvent,
  ToolCall,
  ToolSchema,
  Usage,
} from '../types.js';
import { zeroUsage } from '../types.js';
import type { ModelAliases, Provider } from './base.js';
import { withRetry } from './base.js';

const DEFAULT_ALIASES: ModelAliases = {
  fast: 'claude-haiku-4-5',
  smart: 'claude-sonnet-4-6',
};

const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicProviderOptions {
  /** API key. Falls back to `process.env.ANTHROPIC_API_KEY`. */
  apiKey?: string;
  models?: ModelAliases;
  /** Inject a pre-built `@anthropic-ai/sdk` client. Bypasses lazy import. */
  client?: unknown;
  clientOptions?: Record<string, unknown>;
  /** Default `max_tokens` when a call does not specify one. */
  maxTokens?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyClient = any;

export function anthropicProvider(opts: AnthropicProviderOptions = {}): Provider {
  const aliases = { ...DEFAULT_ALIASES, ...opts.models };
  const defaultMaxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  let clientPromise: Promise<AnyClient> | null = null;

  async function getClient(): Promise<AnyClient> {
    if (opts.client) return opts.client;
    if (!clientPromise) {
      clientPromise = import('@anthropic-ai/sdk' as string).then((mod: AnyClient) => {
        const Anthropic = mod.default ?? mod.Anthropic;
        return new Anthropic({
          apiKey: opts.apiKey ?? process.env.ANTHROPIC_API_KEY,
          ...opts.clientOptions,
        });
      });
    }
    return clientPromise;
  }

  function resolveModel(alias: string): string {
    return aliases[alias] ?? alias;
  }

  function buildParams(req: CompletionRequest): Record<string, unknown> {
    const params: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? defaultMaxTokens,
      messages: toAnthropicMessages(req.messages),
    };
    if (req.system) params.system = req.system;
    if (req.tools?.length) {
      params.tools = req.tools.map(toAnthropicTool);
      params.tool_choice = toAnthropicToolChoice(req.toolChoice);
    }
    return params;
  }

  return {
    name: 'anthropic',
    resolveModel,

    async *stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent> {
      const client = await getClient();
      const params = buildParams(req);

      // The Anthropic SDK's streaming helper exposes a `text` event and a
      // `finalMessage()` promise carrying content blocks + usage. Retry guards
      // the initial connect; mid-stream errors surface to the caller.
      const s = await withRetry<AnyClient>(
        () => Promise.resolve(client.messages.stream(params, { signal: req.signal })),
        { signal: req.signal },
      );

      for await (const delta of collectText(s)) yield { type: 'text', delta };

      const msg = (await s.finalMessage()) as AnyClient;
      const toolCalls = extractToolCalls(msg);
      for (const call of toolCalls) yield { type: 'tool_call', toolCall: call };

      const content = (msg.content ?? [])
        .filter((b: AnyClient) => b.type === 'text')
        .map((b: AnyClient) => b.text)
        .join('');

      yield {
        type: 'done',
        result: { content, toolCalls, usage: toUsage(msg.usage), model: req.model },
      };
    },

    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const client = await getClient();
      const response = await withRetry<AnyClient>(
        () => client.messages.create(buildParams(req), { signal: req.signal }),
        { signal: req.signal },
      );
      let content = '';
      for (const block of response.content ?? []) {
        if (block.type === 'text') content += block.text;
      }
      return {
        content,
        toolCalls: extractToolCalls(response),
        usage: toUsage(response.usage),
        model: req.model,
      };
    },
  };
}

/** Buffer the SDK's `text` events into an async iterable of deltas. */
async function* collectText(stream: AnyClient): AsyncIterable<string> {
  const queue: string[] = [];
  let done = false;
  let resolve: (() => void) | null = null;
  stream.on('text', (t: string) => {
    queue.push(t);
    resolve?.();
  });
  stream.on('end', () => {
    done = true;
    resolve?.();
  });
  stream.on('error', () => {
    done = true;
    resolve?.();
  });
  while (!done || queue.length) {
    if (queue.length) {
      yield queue.shift()!;
    } else {
      await new Promise<void>((r) => (resolve = r));
      resolve = null;
    }
  }
}

function extractToolCalls(msg: AnyClient): ToolCall[] {
  return (msg.content ?? [])
    .filter((b: AnyClient) => b.type === 'tool_use')
    .map((b: AnyClient): ToolCall => ({ id: b.id, name: b.name, args: b.input ?? {} }));
}

// ── Translation: canonical → Anthropic wire format ───────────────────────────

function toAnthropicMessages(messages: Message[]): AnyClient[] {
  const out: AnyClient[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // system is a separate param

    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content ?? '' };
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (m.role === 'assistant') {
      const content: AnyClient[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
      }
      out.push({ role: 'assistant', content: content.length ? content : '' });
      continue;
    }

    out.push({ role: 'user', content: m.content ?? '' });
  }
  return out;
}

function toAnthropicTool(t: ToolSchema): AnyClient {
  return { name: t.name, description: t.description, input_schema: t.parameters };
}

function toAnthropicToolChoice(choice: CompletionRequest['toolChoice']): AnyClient {
  if (!choice || choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  return { type: 'tool', name: choice.name };
}

function toUsage(u: AnyClient): Usage {
  if (!u) return zeroUsage();
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  return { promptTokens: input, completionTokens: output, totalTokens: input + output };
}
