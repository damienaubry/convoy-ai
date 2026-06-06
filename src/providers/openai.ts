/**
 * Convoy — OpenAI provider.
 *
 * The `openai` package is an optional peer dependency: it is imported lazily on
 * first use, so installing Convoy does not require it unless you create this
 * provider. The SDK client is typed loosely on purpose — Convoy does not pull
 * the vendor's types into its build surface.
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
import { safeParse, withRetry } from './base.js';

const DEFAULT_ALIASES: ModelAliases = { fast: 'gpt-4o-mini', smart: 'gpt-4o' };

export interface OpenAIProviderOptions {
  /** API key. Falls back to `process.env.OPENAI_API_KEY`. */
  apiKey?: string;
  /** Override or extend the alias → model map. */
  models?: ModelAliases;
  /** Inject a pre-built `openai` client (e.g. Azure). Bypasses lazy import. */
  client?: unknown;
  /** Passed to the SDK constructor (baseURL, organization, …). */
  clientOptions?: Record<string, unknown>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyClient = any;

export function openaiProvider(opts: OpenAIProviderOptions = {}): Provider {
  const aliases = { ...DEFAULT_ALIASES, ...opts.models };
  let clientPromise: Promise<AnyClient> | null = null;

  async function getClient(): Promise<AnyClient> {
    if (opts.client) return opts.client;
    if (!clientPromise) {
      clientPromise = import('openai' as string).then((mod: AnyClient) => {
        const OpenAI = mod.default ?? mod.OpenAI;
        return new OpenAI({
          apiKey: opts.apiKey ?? process.env.OPENAI_API_KEY,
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
      messages: toOpenAIMessages(req),
    };
    if (req.tools?.length) {
      params.tools = req.tools.map(toOpenAITool);
      params.tool_choice = toOpenAIToolChoice(req.toolChoice);
    }
    if (req.maxTokens) params.max_tokens = req.maxTokens;
    return params;
  }

  return {
    name: 'openai',
    resolveModel,

    async *stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent> {
      const client = await getClient();
      const params = {
        ...buildParams(req),
        stream: true,
        stream_options: { include_usage: true },
      };
      const stream = await withRetry<AnyClient>(
        () => client.chat.completions.create(params, { signal: req.signal }),
        { signal: req.signal },
      );

      let content = '';
      const acc: Record<number, { id: string; name: string; arguments: string }> = {};
      let usage: Usage = zeroUsage();
      const queued: ProviderStreamEvent[] = [];

      for await (const chunk of stream as AsyncIterable<AnyClient>) {
        if (chunk.usage) usage = toUsage(chunk.usage);
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) {
          content += delta.content;
          queued.push({ type: 'text', delta: delta.content });
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx: number = tc.index;
            acc[idx] ??= { id: '', name: '', arguments: '' };
            if (tc.id) acc[idx]!.id = tc.id;
            if (tc.function?.name) acc[idx]!.name += tc.function.name;
            if (tc.function?.arguments) acc[idx]!.arguments += tc.function.arguments;
          }
        }
        while (queued.length) yield queued.shift()!;
      }

      const toolCalls: ToolCall[] = Object.values(acc).map((tc) => ({
        id: tc.id,
        name: tc.name,
        args: safeParse(tc.arguments),
      }));
      for (const call of toolCalls) yield { type: 'tool_call', toolCall: call };

      yield { type: 'done', result: { content, toolCalls, usage, model: req.model } };
    },

    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const client = await getClient();
      const response = await withRetry<AnyClient>(
        () => client.chat.completions.create(buildParams(req), { signal: req.signal }),
        { signal: req.signal },
      );
      const choice = response.choices?.[0];
      const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map(
        (tc: AnyClient): ToolCall => ({
          id: tc.id,
          name: tc.function.name,
          args: safeParse(tc.function.arguments),
        }),
      );
      return {
        content: choice?.message?.content ?? '',
        toolCalls,
        usage: toUsage(response.usage),
        model: req.model,
      };
    },
  };
}

// ── Translation: canonical → OpenAI wire format ──────────────────────────────

function toOpenAIMessages(req: CompletionRequest): AnyClient[] {
  const out: AnyClient[] = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const m of req.messages) out.push(toOpenAIMessage(m));
  return out;
}

function toOpenAIMessage(m: Message): AnyClient {
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.toolCallId, content: m.content ?? '' };
  }
  if (m.role === 'assistant' && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content,
      tool_calls: m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
      })),
    };
  }
  return { role: m.role, content: m.content ?? '' };
}

function toOpenAITool(t: ToolSchema): AnyClient {
  return {
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  };
}

function toOpenAIToolChoice(choice: CompletionRequest['toolChoice']): AnyClient {
  if (!choice || choice === 'auto') return 'auto';
  if (choice === 'required') return 'required';
  return { type: 'function', function: { name: choice.name } };
}

function toUsage(u: AnyClient): Usage {
  return {
    promptTokens: u?.prompt_tokens ?? 0,
    completionTokens: u?.completion_tokens ?? 0,
    totalTokens: u?.total_tokens ?? (u?.prompt_tokens ?? 0) + (u?.completion_tokens ?? 0),
  };
}
