# Agents

An agent is a declarative descriptor — instructions, tools, a model tier, and a `describe` string that doubles as the router's catalog entry — driven by one shared reason→call-tools→iterate loop.

Defined with `defineAgent`. The full type lives in [src/core/agent.ts](../src/core/agent.ts); the loop that runs it in [src/core/loop.ts](../src/core/loop.ts).

```ts
import { defineAgent } from 'convoy-ai';

const support = defineAgent({
  id: 'support',
  describe: 'Order status, shipping, returns and account questions',
  instructions: 'You are a concise, friendly customer-support agent.',
});
```

## `describe` doubles as the router catalog

`describe` is a one-line capability description. It is the **single routing source of truth**: the router reads exactly this string to decide whether to select the agent — there is no second hand-synced catalog. If omitted it defaults to `id` (see `agentDescription` in [src/core/agent.ts](../src/core/agent.ts)). Write it as a description of what the agent handles, not a name.

```ts
describe: 'Account balance, invoices, payments and refunds',
```

## Static vs dynamic instructions

`instructions` is either a string or a function of the run context. The function form runs per turn and can be async — use it to inject state, history, or values produced by `context()`.

```ts
// static
instructions: 'You manage the calendar. Confirm what you booked.',

// dynamic: a function of AgentContext (RunContext + history)
instructions: (ctx) => {
  const sources = (ctx.data.sources as string[] | undefined) ?? [];
  return [
    'You are a billing agent. Be precise about money.',
    sources.length ? `Connected sources: ${sources.join(', ')}.` : 'No source connected.',
  ].join(' ');
},
```

`AgentContext` extends `RunContext` (`{ sessionId, message, data, signal? }`) with the conversation `history` — messages *excluding* the current one.

## Model tiers and per-message `escalate()`

`model` is an alias (`'fast'` | `'smart'`) or a concrete model id; the active provider resolves aliases. Default is `'smart'`.

For a `fast` agent, `escalate(message)` is a content-aware dial: return `true` and the call is bumped to `smartModel` (default `'smart'`) for that message only. The resolution rule is in `resolveAgentModel` ([src/core/agent.ts](../src/core/agent.ts)) — escalation applies **only** when `model === 'fast'`.

```ts
const analytics = defineAgent({
  id: 'analytics',
  model: 'fast',
  escalate: (m) => /forecast|trend|project|compare/i.test(m),
  describe: 'Business metrics: revenue, active users, conversion, forecasts',
  instructions: 'You are a data analyst. Answer with concrete numbers.',
});
```

Cheap by default, smart only when the message warrants it. The concrete model actually used is reported back in the run result.

## Tools

A tool is `{ name, description, parameters, execute }` — one canonical shape (see [src/core/tools.ts](../src/core/tools.ts)). `parameters` is a JSON schema; only `name`, `description`, and `parameters` are sent to the provider.

`execute(args, ctx)` receives the parsed args and the `RunContext`. It may be sync or async and can return **any** JSON-serializable value — strings pass through, everything else is `JSON.stringify`'d automatically before the model reads it (`encodeToolResult`). You never hand-serialize.

```ts
import { defineTool } from 'convoy-ai';

const lookupOrder = defineTool({
  name: 'lookup_order',
  description: 'Look up an order by its id',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  execute: ({ id }, ctx) => {
    // ctx: { sessionId, message, data, signal? }
    return ORDERS[id] ?? { error: 'order not found' }; // object → JSON-encoded for the model
  },
});
```

**Errors are recoverable.** If `execute` throws, the loop catches it and surfaces `{ error: <message> }` to the model as the tool result, so the agent can recover instead of crashing the turn ([src/core/loop.ts](../src/core/loop.ts)). Tools are also executed **in parallel** within a step, and an `AbortSignal` is threaded through `ctx.signal` for IO-bound tools to honor.

### `ctx.data`

`ctx.data` is host-supplied, typed data shared by every tool and by `instructions()`/`context()`: user ids, db handles, resolved adapters. It originates from `run({ data })` and is augmented by `context()`.

## Lazy `context()`

`context()` runs **only when this agent is selected**, before the loop. Its returned object is merged into `ctx.data`, so it's reachable from `instructions()` and every tool. Expensive context assembly (resolving an adapter, a DB read) becomes opt-in per agent rather than always-on.

```ts
import { defineAgent, resolveAdapter, listActiveLabels } from 'convoy-ai';

const billing = defineAgent({
  id: 'billing',
  describe: 'Account balance, invoices, payments and refunds',
  // runs only if the router picks billing
  context: async (ctx) => ({
    payments: await resolveAdapter(PAYMENT_ADAPTERS, ctx.data),
    sources: await listActiveLabels(PAYMENT_ADAPTERS, ctx.data),
  }),
  instructions: (ctx) => {
    const sources = (ctx.data.sources as string[] | undefined) ?? [];
    return sources.length
      ? `You are a billing agent. Connected sources: ${sources.join(', ')}.`
      : 'You are a billing agent. No payment source connected.';
  },
  tools: [/* tools read ctx.data.payments */],
});
```

## `maxSteps`

`maxSteps` caps the number of LLM rounds in the loop (default `10`). Each round is one model call; after a round that requests tools, results are fed back and the loop iterates. If the agent never stops requesting tools, the loop stops at `maxSteps` — preventing runaway cost. The run result exposes `steps` (rounds executed) and, internally, whether the cap was hit.

```ts
const deepResearch = defineAgent({
  id: 'research',
  maxSteps: 20, // allow more tool rounds for multi-hop research
  describe: 'Multi-step research across internal sources',
  instructions: 'Research thoroughly before answering.',
});
```

## `routable: false` — background agents

`routable` defaults to `true`. Set it `false` for agents the router must never auto-select; they run **only** when invoked explicitly via `run({ agent })`. Useful for scheduled jobs and pipelines.

```ts
const digest = defineAgent({
  id: 'digest',
  routable: false, // only runnable via run({ agent: 'digest' })
  describe: 'Generates a daily summary (background only)',
  instructions: 'Summarize the day in 3 bullet points.',
});

// later, from a cron/worker:
await convoy.run({ message: 'today', sessionId: 'cron:digest', agent: 'digest' });
```

## A full worked agent

Billing pulls every part of the surface together — dynamic instructions, lazy `context()` feeding `ctx.data`, a tool reading that data, error fallback, and a `smart` tier:

```ts
import { defineAgent, defineTool, resolveAdapter, listActiveLabels } from 'convoy-ai';

export const billing = defineAgent({
  id: 'billing',
  model: 'smart',
  describe: 'Account balance, invoices, payments and refunds',
  context: async (ctx) => ({
    payments: await resolveAdapter(PAYMENT_ADAPTERS, ctx.data),
    sources: await listActiveLabels(PAYMENT_ADAPTERS, ctx.data),
  }),
  instructions: (ctx) => {
    const sources = (ctx.data.sources as string[] | undefined) ?? [];
    return [
      'You are a billing agent. Be precise about money.',
      sources.length
        ? `Connected payment sources: ${sources.join(', ')}.`
        : 'No payment source connected.',
    ].join(' ');
  },
  tools: [
    defineTool({
      name: 'get_balance',
      description: 'Return the current account balance from the active payment provider',
      parameters: { type: 'object', properties: {} },
      execute: async (_args, ctx) => {
        if (!ctx.data.payments) return { error: 'No payment provider connected.' };
        return ctx.data.payments.getBalance(); // object → JSON-encoded automatically
      },
    }),
  ],
});
```

See the full five-agents-plus-background fleet in [examples/full/agents.ts](../examples/full/agents.ts).
