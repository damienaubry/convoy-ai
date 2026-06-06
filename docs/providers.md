# Providers

A `Provider` hides a vendor SDK behind one OpenAI-shaped interface and resolves semantic model aliases (`fast` / `smart`) to concrete model ids — add a vendor by implementing the interface and nothing else in Convoy changes.

## The interface

Every provider implements four members ([src/providers/base.ts](../src/providers/base.ts)):

```ts
interface Provider {
  readonly name: string;                 // health key, e.g. 'openai'
  resolveModel(alias: string): string;   // 'smart' -> 'gpt-4o'; unknown ids pass through
  stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent>;
  complete(req: CompletionRequest): Promise<CompletionResult>;
}
```

`stream` yields `{ type: 'text' }` / `{ type: 'tool_call' }` deltas and finishes with a single `{ type: 'done', result }` carrying the full content, tool calls and usage. `complete` is the non-streaming path used by the router and one-shot calls. Both consume the canonical `CompletionRequest` and return canonical types ([src/types.ts](../src/types.ts)) — no vendor structures leak out.

## Built-in providers

`openai` and `@anthropic-ai/sdk` are **optional peer dependencies**: each is imported lazily on first use, so installing Convoy never pulls a vendor SDK unless you create that provider.

```ts
import { createConvoy, openaiProvider, anthropicProvider } from 'convoy-ai';

const convoy = createConvoy({
  agents,
  provider: openaiProvider(),     // reads OPENAI_API_KEY
  // provider: anthropicProvider(), // reads ANTHROPIC_API_KEY
});
```

### String shorthand

`provider` also accepts a string — `'openai'` or `'anthropic'` — resolved to the matching factory with default options (key from the environment):

```ts
createConvoy({ agents, provider: 'anthropic' });
```

`resolveProvider` ([src/providers/resolve.ts](../src/providers/resolve.ts)) does this at construction time, so the choice is **local to this pipeline**, not a global switch — two pipelines can run two providers. Reach for the factory (`anthropicProvider({ … })`) when you need a custom key, model aliases, or an injected client; a string can't carry those.

## Model aliases: `fast` / `smart`

Agents pick a model *tier*, not a model id. Each provider ships defaults:

| Alias | `openaiProvider` | `anthropicProvider` |
|-------|------------------|---------------------|
| `fast` | `gpt-4o-mini` | `claude-haiku-4-5` |
| `smart` | `gpt-4o` | `claude-sonnet-4-6` |

`defineAgent` defaults to `model: 'smart'`. `escalate` (and `smartModel`) flip an agent from fast to smart at runtime. Override or extend the alias map with `models` — unknown values pass through `resolveModel` unchanged, so you can also name a concrete id directly:

```ts
const provider = openaiProvider({
  models: { fast: 'gpt-4o-mini', smart: 'gpt-4o', cheap: 'gpt-3.5-turbo' },
});

provider.resolveModel('smart');         // 'gpt-4o'
provider.resolveModel('gpt-4.1-mini');  // 'gpt-4.1-mini' (passes through)
```

## The canonical request, translated per provider

Convoy builds one provider-neutral `CompletionRequest` — system prompt kept separate, canonical `Message[]`, `ToolSchema[]`, `toolChoice`, `maxTokens`, `signal` — and each provider translates it to its wire format:

- **OpenAI** ([src/providers/openai.ts](../src/providers/openai.ts)): `system` is prepended as a `{ role: 'system' }` message; tool results map to `{ role: 'tool', tool_call_id }`; assistant tool calls become `tool_calls` with stringified arguments. `toolChoice` maps `auto`/`required`/`{ name }` to `'auto'`/`'required'`/`{ type: 'function', function: { name } }`.
- **Anthropic** ([src/providers/anthropic.ts](../src/providers/anthropic.ts)): `system` becomes the top-level `system` param; `tool` messages become `tool_result` blocks coalesced into a `user` message; assistant tool calls become `tool_use` blocks. `toolChoice` maps to `{ type: 'auto' }` / `{ type: 'any' }` / `{ type: 'tool', name }`. `max_tokens` is always sent (Anthropic requires it), defaulting to `4096` or the provider's `maxTokens` option.

You never construct these shapes — the agent loop does. This is the only layer that knows a vendor's message schema.

## Token usage — streaming and non-streaming

Usage is threaded out of **every** call, not just non-streaming ones. The OpenAI stream sets `stream_options: { include_usage: true }` and reads the final usage chunk; the Anthropic stream reads `finalMessage().usage`. Both normalize to the canonical `Usage`:

```ts
interface Usage { promptTokens: number; completionTokens: number; totalTokens: number }
```

`convoy.run(...)` surfaces the summed usage (and `costUsd`) across all steps in its result.

## Cost estimation

`estimateCost(model, usage, pricing?)` computes USD cost. Prices are **config, not source** — rates are USD per **1,000,000 tokens**, the unit vendors publish ([src/providers/cost.ts](../src/providers/cost.ts)):

```ts
import { estimateCost, DEFAULT_PRICING } from 'convoy-ai';

estimateCost('gpt-4o', { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 });
// (1000/1e6)*2.5 + (500/1e6)*10 = 0.0075
```

`DEFAULT_PRICING` covers the models Convoy ships aliases for (treat it as a starting point — vendor prices drift). An **unknown model returns `null`** and warns once, rather than silently mispricing:

```ts
estimateCost('some-new-model', usage); // null + console.warn (once per model)
```

Override prices globally via `createConvoy({ pricing })` — your table is passed straight to `estimateCost`:

```ts
const convoy = createConvoy({
  agents,
  provider: openaiProvider(),
  pricing: {
    ...DEFAULT_PRICING,
    'gpt-4o': { input: 2.5, output: 10 },        // override a drifted rate
    'gpt-4.1-mini': { input: 0.4, output: 1.6 }, // add a model
  },
});
```

## Retry

`withRetry` wraps **every** provider call uniformly — symmetric across vendors, not bolted onto one path. It retries on `429`, `529`, any `5xx`, or an Anthropic `overloaded_error`, with exponential backoff, and respects an `AbortSignal`:

```ts
import { withRetry } from 'convoy-ai';

const result = await withRetry(() => callSomething(), {
  retries: 3,   // default 3
  baseMs: 500,  // default 500; delay = baseMs * 2 ** attempt
  signal,
});
```

## Injecting a pre-built client (Azure / custom baseURL)

Pass `client` to bypass the lazy import entirely, or `clientOptions` to forward constructor options (e.g. `baseURL`, `organization`) to the SDK:

```ts
import { AzureOpenAI } from 'openai';
import { openaiProvider } from 'convoy-ai';

// Pre-built client — Convoy never imports 'openai' itself.
const provider = openaiProvider({
  client: new AzureOpenAI({ endpoint, apiKey, apiVersion }),
});

// Or let Convoy construct it, forwarding options:
const custom = openaiProvider({
  apiKey: process.env.OPENAI_API_KEY,
  clientOptions: { baseURL: 'https://my-proxy.example.com/v1' },
});
```

`anthropicProvider` accepts the same `client` / `clientOptions`, plus `maxTokens` for the default per-call `max_tokens`.

## Writing your own provider

Implement the interface and pass it as `provider`. Translate canonical types to your vendor's wire format and back; wrap calls in `withRetry`; surface real `Usage`:

```ts
import { withRetry, type Provider } from 'convoy-ai';
import type { CompletionRequest, CompletionResult, ProviderStreamEvent } from 'convoy-ai';

const ALIASES: Record<string, string> = { fast: 'tiny-1', smart: 'big-1' };

export function myProvider(opts: { apiKey?: string } = {}): Provider {
  const client = makeClient(opts.apiKey ?? process.env.MY_API_KEY);

  return {
    name: 'my-provider',

    resolveModel: (alias) => ALIASES[alias] ?? alias,

    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const res = await withRetry(
        () => client.generate(toWire(req)),
        { signal: req.signal },
      );
      return {
        content: res.text,
        toolCalls: res.toolCalls ?? [],
        usage: {
          promptTokens: res.usage.in,
          completionTokens: res.usage.out,
          totalTokens: res.usage.in + res.usage.out,
        },
        model: req.model,
      };
    },

    async *stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent> {
      const s = await withRetry(() => client.stream(toWire(req)), { signal: req.signal });
      let content = '';
      for await (const chunk of s) {
        if (chunk.text) {
          content += chunk.text;
          yield { type: 'text', delta: chunk.text };
        }
      }
      // Emit any tool calls, then a single terminal 'done'.
      yield {
        type: 'done',
        result: { content, toolCalls: [], usage: zeroUsage, model: req.model },
      };
    },
  };
}
```

Contract notes:

- `stream` **must** end with exactly one `{ type: 'done', result }` carrying the full assembled `content`, `toolCalls` and `usage`.
- `resolveModel` must pass unknown values through unchanged so callers can name concrete ids.
- Return real token `Usage` from both methods — it feeds `estimateCost` and the `onUsage` hook. Add your models to `createConvoy({ pricing })` or `estimateCost` returns `null`.
