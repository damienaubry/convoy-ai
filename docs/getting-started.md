# Getting started

Wire a set of agents to a provider, call `run()`, and get a routed, tool-using, streamed answer back — with usage and cost attached.

## Installation

The core has zero runtime dependencies. The provider SDKs are optional peers — install only the one you use.

```bash
npm install convoy-ai
npm install openai            # for openaiProvider()
npm install @anthropic-ai/sdk # for anthropicProvider()
```

Convoy is ESM and TypeScript-first. The providers are imported lazily on first use, so installing Convoy never pulls in a vendor SDK you don't touch.

## 30-second quick start

```ts
import { createConvoy, defineAgent, openaiProvider } from 'convoy-ai';

const support = defineAgent({
  id: 'support',
  describe: 'Order status, shipping and returns', // the router reads this
  instructions: 'You are a friendly customer-support agent. Keep replies short.',
});

const convoy = createConvoy({
  agents: [support],
  provider: openaiProvider(), // reads OPENAI_API_KEY
});

const result = await convoy.run({ message: 'Where is my order?', sessionId: 'user-abc' });
console.log(result.agentId, result.content); // 'support' '…'
```

`createConvoy` defaults memory to an in-process store and builds the router from your agents' `describe` fields — there is no second catalog to maintain. See [src/core/pipeline.ts](../src/core/pipeline.ts).

## Your first 2-agent system

Two agents, one tool. The router classifies each message and dispatches to the right specialist.

```ts
import { createConvoy, defineAgent, defineTool, openaiProvider } from 'convoy-ai';

const ORDERS: Record<string, { status: string; eta: string }> = {
  o123: { status: 'shipped', eta: 'tomorrow' },
};

const support = defineAgent({
  id: 'support',
  model: 'smart', // default
  describe: 'Order status, shipping and returns',
  instructions: 'You are a friendly customer-support agent. Keep replies short.',
  tools: [
    defineTool({
      name: 'lookup_order',
      description: 'Look up an order by its id',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      // args are the parsed tool call; ctx is the RunContext
      execute: ({ id }: { id: string }, ctx) => ORDERS[id] ?? { error: 'order not found' },
    }),
  ],
});

const billing = defineAgent({
  id: 'billing',
  model: 'fast',
  describe: 'Invoices, payments, refunds and subscription plans',
  instructions: 'You handle billing questions. Be precise about amounts and dates.',
});

const convoy = createConvoy({ agents: [support, billing], provider: openaiProvider() });
```

A few things worth knowing:

- **`describe`** is the single source of truth the router uses to pick an agent. Omit it and the router falls back to the agent's `id`.
- **`model`** is a tier alias — `'fast'` or `'smart'` (or a concrete model id). It defaults to `'smart'`.
- **`defineTool`** takes a JSON-schema `parameters` object. The `execute` return value is JSON-encoded for the model automatically; its second argument is the `RunContext` (`{ sessionId, message, data, signal? }`).
- The agent loop (reason → call tools → feed results → iterate) is the framework's, capped at `maxSteps` (default 10). See [src/core/loop.ts](../src/core/loop.ts).

See [src/core/agent.ts](../src/core/agent.ts) and [src/core/tools.ts](../src/core/tools.ts) for the full agent and tool definitions.

## Running with a real provider

`provider` accepts a string shorthand (`'openai'` / `'anthropic'`) that reads the matching `*_API_KEY` from the environment, or a `Provider` instance for full control. Swapping providers needs no other change.

```ts
import { createConvoy, anthropicProvider } from 'convoy-ai';

// Shorthand — reads ANTHROPIC_API_KEY:
const convoy = createConvoy({ agents: [support, billing], provider: 'anthropic' });

// …or the factory, for a custom key / model aliases / injected client:
const convoy2 = createConvoy({
  agents: [support, billing],
  provider: anthropicProvider({ models: { fast: 'claude-haiku-4-5', smart: 'claude-sonnet-4-6' } }),
});
```

The string is resolved to a provider instance at construction time (see [src/providers/resolve.ts](../src/providers/resolve.ts)) — it is local to this pipeline, not a global switch, so two pipelines can run two providers.

Default model aliases:

| Provider | `fast` | `smart` |
|---|---|---|
| `openaiProvider()` | `gpt-4o-mini` | `gpt-4o` |
| `anthropicProvider()` | `claude-haiku-4-5` | `claude-sonnet-4-6` |

Override the map with `models`, or inject a pre-built client (e.g. Azure):

```ts
openaiProvider({ apiKey: '…', models: { fast: 'gpt-4o-mini', smart: 'gpt-4o' } });
```

Maintaining a session is just reusing a `sessionId` across calls — memory load/persist is handled for you:

```ts
const sessionId = 'demo-user';
for (const message of ['Where is my order o123?', 'And can I get a refund on it?']) {
  const res = await convoy.run({ message, sessionId });
  console.log(res.agentId, res.content);
}
```

## Reading the result

`run()` resolves to a `ConvoyResult` ([src/core/pipeline.ts](../src/core/pipeline.ts)):

```ts
const res = await convoy.run({ message: 'Where is my order o123?', sessionId: 'user-abc' });

res.content;   // string — the assistant's reply
res.agentId;   // producing agent id, or 'router' | 'gate' | 'error' for non-agent outcomes
res.outcome;   // 'agent' | 'missing' | 'direct' | 'blocked' | 'error'
res.toolsUsed; // string[] — tool names invoked, in order
res.steps;     // number of LLM rounds executed
res.usage;     // { promptTokens, completionTokens, … }
res.costUsd;   // number | null — USD estimate from real token usage (null if unknown model)
```

The `outcome` tells you which branch the pipeline took:

| `outcome` | Meaning | `agentId` |
|---|---|---|
| `agent` | An agent handled the message | the agent's id |
| `direct` | The router answered directly (greeting / small talk) | `'router'` |
| `missing` | No agent matched; the unmet intent was logged | `'router'` |
| `blocked` | An `authorize` hook denied the agent | `'gate'` |
| `error` | The agent loop threw | `'error'` |

Force a specific agent and bypass the router with `run({ agent: 'billing', … })` — useful for agents marked `routable: false`.

## Streaming

If all you want is to stream the answer text, pass `onChunk` — sugar that fires on each text delta:

```ts
await convoy.run({ message, sessionId, onChunk: (text) => process.stdout.write(text) });
```

For the full picture (routing, tool calls, cost), pass `onEvent` to receive transport-agnostic progress events as they happen. Wire them to stdout, SSE, a WebSocket — Convoy never imports a transport. Both callbacks may be set at once. See [src/streaming/events.ts](../src/streaming/events.ts).

```ts
await convoy.run({
  message: 'Where is my order o123?',
  sessionId: 'user-abc',
  onEvent: (e) => {
    switch (e.type) {
      case 'route':       console.log('routed:', e.payload); break;
      case 'step':        console.log('step', e.index); break;
      case 'text':        process.stdout.write(e.delta); break; // stream the reply
      case 'tool_call':   console.log('calling', e.name, e.args); break;
      case 'tool_result': console.log(e.name, '→', e.result); break;
      case 'done':        console.log('\ncost', e.costUsd); break;
      case 'error':       console.error(e.code, e.message); break;
    }
  },
});
```

The `ConvoyEvent` union ([src/streaming/events.ts](../src/streaming/events.ts)):

- `{ type: 'route', payload }` — the routing decision (`outcome`, `agentId?`, `intent?`).
- `{ type: 'step', index }` — a new LLM round began.
- `{ type: 'text', delta }` — a streamed text chunk.
- `{ type: 'tool_call', name, args }` — the model requested a tool.
- `{ type: 'tool_result', name, result, isError }` — a tool finished (`result` is truncated for transport).
- `{ type: 'done', content, agentId, usage, costUsd }` — the run finished.
- `{ type: 'error', message, code }` — the run failed.

## Cancellation

Pass an `AbortSignal` and it reaches the SDK request and your tools — aborting stops the spend.

```ts
const ac = new AbortController();
const p = convoy.run({ message: 'long task', sessionId: 's1', signal: ac.signal });
ac.abort(); // resolves with outcome 'error', code 'aborted'
```

## Where to go next

- [`examples/basic`](../examples/basic/index.ts) — two agents, in-memory sessions, ~40 lines.
- [`examples/cli`](../examples/cli/chat.ts) — an interactive terminal chat (routing, tools, streaming, memory, cost).
- [`examples/web`](../examples/web/server.ts) — a browser chat app on Node's built-in HTTP server, streaming over SSE.
- [`examples/worker`](../examples/worker/index.ts) — an autonomous batch worker (no chat); runs offline with a mock provider.
- [`examples/full`](../examples/full/server.ts) — an Express server: five agents + a background agent, Redis sessions, the adapter pattern, an `authorize` gate and cost metering.

Run any of them with `npm run example:<name>` — e.g. `ANTHROPIC_API_KEY=… npm run example:cli` (or `OPENAI_API_KEY`; `worker` needs no key).

- Read [src/core/loop.ts](../src/core/loop.ts) and [src/core/pipeline.ts](../src/core/pipeline.ts) — the whole core fits in two short files.
