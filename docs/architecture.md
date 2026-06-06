# Architecture

Convoy is one owned agent loop plus an LLM router, talking to a small set of swappable ports (memory, provider, hooks, events) so the core imports no database and no transport.

This is a design doc — the *why* behind the shape. For task-oriented usage see the other files in [`docs/`](.).

## Design decisions

A hand-rolled multi-agent system usually rots in predictable ways. Convoy encodes the fix for each as a structural invariant, not a convention:

- **One owned agent loop, not copy-pasted.** The reason→call-tools→feed-results→iterate loop lives once in [src/core/loop.ts](../src/core/loop.ts). Agents are declarative descriptors; none of them re-implement the loop, so it cannot drift (one caps iterations, another doesn't; one runs tools in parallel, another serially).
- **Agents self-describe to the router — one source of truth.** An agent's `describe` string *is* the router catalog. [src/core/router.ts](../src/core/router.ts) derives its agent list from the same `AgentDefinition`s the pipeline runs; there is no second, hand-synced list to fall out of date.
- **Real token→cost.** `usage` is threaded out of every provider call and summed across loop rounds, then priced in [src/providers/cost.ts](../src/providers/cost.ts). Cost is computed from observed tokens, not estimated from input length and silently discarded.
- **`AbortSignal` end-to-end.** One signal flows `run → loop → provider stream → tool execute`. Aborting actually stops the spend, because the signal reaches the SDK request — not just the outer `await`.
- **Symmetric retry.** `withRetry` in [src/providers/base.ts](../src/providers/base.ts) wraps *every* provider call, with one retryable-error predicate (`429/529/5xx/overloaded`) shared across OpenAI and Anthropic — not bolted onto one vendor's path.
- **A hard `maxSteps` cap** (default 10) bounds every loop. A runaway model burns 10 rounds, not your budget.
- **One canonical `Message` schema** across every memory tier and provider (see [src/memory/base.ts](../src/memory/base.ts)). Stores translate at their edge; the core never branches on storage.
- **Structured router output.** The routing decision is read from a forced tool call (`select_route`), not string-stripped from free-form text.

## The run lifecycle

`createConvoy(...).run(params)` is a linear, early-return sequence ([src/core/pipeline.ts](../src/core/pipeline.ts)). The invariant: **every branch persists exactly one turn** (`user` message + `assistant` reply), so memory stays coherent whether the agent ran, the router replied, access was denied, or the loop threw.

```
load history
  → select agent  (forced via run({ agent }), or router.route)
      ├─ unknown forced agent   → persist · outcome 'error'
      ├─ router 'missing'       → onMissingCapability hook · persist · outcome 'missing'
      └─ router 'direct'        → persist · outcome 'direct'
  → authorize hook (optional)
      └─ denied                 → persist · outcome 'blocked'
  → run agent loop
      ├─ success                → onUsage hook · persist · outcome 'agent'
      └─ throw / abort          → outcome 'error'
```

```ts
import { createConvoy, defineAgent, openaiProvider } from 'convoy-ai';

const convoy = createConvoy({
  agents: [defineAgent({ id: 'support', describe: 'Orders & shipping', instructions: '…' })],
  provider: openaiProvider(),
});

const { content, agentId, outcome, usage, costUsd } = await convoy.run({
  message: 'Where is my order?',
  sessionId: 'user-abc',
});
```

`outcome` is one of `'agent' | 'missing' | 'direct' | 'blocked' | 'error'`. For non-agent outcomes `agentId` is a sentinel — `'router'` (missing/direct), `'gate'` (blocked), or `'error'` — and `usage`/`costUsd` are zeroed/`null`, because no agent LLM round ran. Only the `'agent'` path carries real usage and cost.

Note the ordering: history loads *before* routing (the router gets a `historyWindow` of recent turns as context), and authorization runs *after* selection but *before* the loop — so a blocked agent never spends a token.

## The agent loop

[src/core/loop.ts](../src/core/loop.ts) is the one place tools get called. Per the selected agent it:

1. Runs the agent's lazy `context(ctx)` (if any) and merges the result into `ctx.data` — expensive context assembly is opt-in per agent, never paid for agents that weren't selected.
2. Resolves the model alias, applying `fast→smart` escalation when `escalate(message)` returns true.
3. Loops up to `maxSteps`: stream a completion, sum `usage`, and if the model returned tool calls, execute them **in parallel** (`Promise.all`), append `tool` messages, and iterate. An unknown tool or a thrown `execute` becomes a JSON `{ error }` message fed back to the model (structured recovery), not a 500.
4. Stops when the model returns no tool calls (`finished`) or hits the cap (`hitStepLimit`), then prices the accumulated usage.

`throwIfAborted` is checked before the loop and at the top of every round; the same signal is passed into the provider stream and each `tool.execute`.

## Five core concepts

| Concept | Why it exists |
|---|---|
| **Agent** (`defineAgent`) | A declarative descriptor: `instructions` (static or `(ctx) => string`), `tools`, a model tier, and a `describe` that doubles as the router catalog entry. The loop is the framework's; the agent only supplies behavior. |
| **Tool** (`defineTool`) | `{ name, description, parameters, execute }`. One canonical shape; the return value is JSON-encoded for the model automatically. `execute(args, ctx)` gets the `RunContext` (`sessionId`, `message`, `data`, `signal`). |
| **Router** (`createRouter`) | One cheap LLM call classifying each message into exactly three outcomes — `agent` / `missing` / `direct`. That trichotomy unifies dispatch, graceful degradation, and product telemetry ("what do users want that I can't do yet?") in one place. |
| **Provider** (`openaiProvider` / `anthropicProvider`) | A vendor SDK behind a uniform, OpenAI-shaped interface that resolves `fast`/`smart` aliases and surfaces token usage. Add a vendor by implementing `{ name, resolveModel, stream, complete }`. |
| **Convoy** (`createConvoy`) | The pipeline that wires the four above plus memory and hooks into a single `run()`, and owns the persist-every-branch invariant. |

Memory, adapters, and hooks are supporting pieces — all optional.

## The router contract

`route(message, history?, { signal? }?)` returns a discriminated union:

```ts
type RouteResult =
  | { type: 'agent'; agentId: string }
  | { type: 'missing'; intent: string; suggestedAgent?: string }
  | { type: 'direct'; reply: string };
```

The decision is produced by forcing the `select_route` tool (`toolChoice: { name: 'select_route' }`), whose `agentId` enum is built from the routable agents — the model can only name an agent that exists. Parsing degrades gracefully: forced tool args first, then a JSON-in-content fallback (some models emit JSON despite forced tools), then the caller's `options.fallback` regex net, then an `unmatched()` `missing`. Agents with `routable: false` are excluded from the catalog — they run only via `run({ agent })` (e.g. background jobs).

## In core vs out

In core: the router, the agent loop, the provider interface (+ two implementations), cost estimation, the canonical message schema, the memory `Store` interface (+ three stores), the event stream, and the hook signatures.

Out of core — every one of these is a hook, a port, or an example, never an import:

| Concern | Where it lives |
|---|---|
| Transports / bots (SSE, WebSocket, Telegram) | `onEvent` callback emitting transport-agnostic `ConvoyEvent`s; host picks the wire ([examples/full](../examples/full/server.ts)). |
| Frontend | not Convoy's concern. |
| DB schemas | behind the `Store` port; the core speaks only `Message`. |
| Auth / entitlements / RBAC | the `authorize` hook; the core carries no access-control opinion. |

This is deliberate: the orchestrator depends on **ports**, so it imports no database and no transport.

```
              ┌──────────── createConvoy.run ────────────┐
   Store ◄────┤ memory.load / persist                    │
   Provider ◄─┤ router.route · agent loop stream/complete │
   Router  ◄──┤ select agent                             │
   Hooks   ◄──┤ authorize / onMissingCapability / onUsage │
   onEvent ◄──┤ progress (route·step·text·tool·done·error)│
              └──────────────────────────────────────────┘
```

- **Store** — `{ load, append, save, clear }`, keyed by `sessionId`, speaking canonical `Message`. Swap `memoryStore` ↔ `redisStore` ↔ `tieredStore` with no core change.
- **Provider** — `{ name, resolveModel, stream, complete }`. The loop uses `stream`; the router uses `complete`.
- **Router** — supplied or auto-built from the agents. `createConvoy({ router })` overrides it entirely.
- **Hooks** — `authorize`, `onMissingCapability`, `onUsage`. Omit them and they cost nothing.
- **onEvent** — a `(event: ConvoyEvent) => void` sink for `route | step | text | tool_call | tool_result | done | error`; the framework never imports a transport.

Because the dependencies are these five seams and nothing else, the same `createConvoy` powers a CLI, an SSE server, or a bot — you change the ports, not the core.
