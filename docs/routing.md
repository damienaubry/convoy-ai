# Routing

A single cheap LLM call classifies every incoming message into one of three outcomes — route to an agent, log a missing capability, or reply directly — using a catalog derived from each agent's `describe` and a forced tool call for structured output.

## The one call

`convoy.run()` loads history, then either honors a forced agent or asks the router once. The router lives in [src/core/router.ts](../src/core/router.ts) and the orchestration around it in [src/core/pipeline.ts](../src/core/pipeline.ts).

```ts
import { createConvoy, defineAgent, openaiProvider } from 'convoy-ai';

const convoy = createConvoy({
  provider: openaiProvider(),
  agents: [
    defineAgent({
      id: 'billing',
      describe: 'Handles invoices, refunds, and subscription changes.',
      instructions: 'You are a billing specialist.',
    }),
    defineAgent({
      id: 'support',
      describe: 'Answers product how-to and troubleshooting questions.',
      instructions: 'You are a support engineer.',
    }),
  ],
});

const res = await convoy.run({ message: 'I want a refund', sessionId: 'u1' });
// res.outcome === 'agent', res.agentId === 'billing'
```

The routing call uses the `'fast'` model alias by default (`routerOptions.model` to change it), forces the `select_route` tool, and caps output at 300 tokens.

## Three outcomes

`route()` returns a discriminated `RouteResult`:

```ts
type RouteResult =
  | { type: 'agent'; agentId: string }
  | { type: 'missing'; intent: string; suggestedAgent?: string }
  | { type: 'direct'; reply: string };
```

The pipeline maps each to a `run()` outcome. Every branch — even the non-agent ones — persists a turn so the conversation stays coherent.

| `route()` type | `run()` outcome | `agentId` in result | What happens |
|---|---|---|---|
| `agent`   | `'agent'`   | the selected agent id | authorize, then run the agent loop |
| `missing` | `'missing'` | `'router'`            | fire `onMissingCapability`, reply with `messages.missingCapability` |
| `direct`  | `'direct'`  | `'router'`            | reply with the router's own short answer |

Two further `run()` outcomes never come from the router: `'blocked'` (an `authorize` hook denied the agent, `agentId: 'gate'`) and `'error'` (the agent loop threw, or a forced agent id is unknown, `agentId: 'error'`).

## The catalog is derived, not hand-maintained

There is no second list of capabilities to keep in sync. The router builds its catalog straight from each agent's `describe` via `agentDescription()` ([src/core/agent.ts](../src/core/agent.ts)), which falls back to the agent `id` when `describe` is omitted:

```ts
// inside buildSystemPrompt — router.ts
const catalog = agents
  .map((a) => `- ${a.id}: ${agentDescription(a)}`)
  .join('\n');
```

Only routable agents appear. Agents with `routable: false` are filtered out, so they run only when invoked explicitly with `run({ agent })`:

```ts
defineAgent({
  id: 'nightly-report',
  routable: false, // never offered to the router
  describe: 'Generates the nightly summary.',
  instructions: '…',
});
```

## Structured output via a forced tool call

The decision is read from a forced `select_route` tool call, not by string-stripping JSON out of free-form text. The tool's schema pins `agentId` to an enum of the real agent ids (plus `''`):

```ts
// buildRouteTool — router.ts
{
  name: 'select_route',
  parameters: {
    type: 'object',
    properties: {
      agentId: { type: 'string', enum: ['', ...agentIds] },
      missingCapability: { type: 'string' },
      suggestedAgent: { type: 'string' },
      directReply: { type: 'string' },
    },
  },
}
```

`route()` calls `provider.complete()` with `toolChoice: { name: 'select_route' }` and reads `result.toolCalls[0].args`. `interpret()` then resolves precedence: a valid `agentId` (must be in the live id set) wins, else `missingCapability` (carrying `suggestedAgent` when present), else `directReply`. If none apply, it returns `null` and the fallback chain takes over.

### Fence-stripping fallback

Some models emit JSON in the message content despite a forced tool. `readDecision()` handles that by stripping a ```` ```json ```` fence and `JSON.parse`-ing the content before giving up:

```ts
// readDecision — router.ts
if (args && Object.keys(args).length) return args; // preferred: the tool call
const cleaned = content.trim()
  .replace(/^```(?:json)?\s*/i, '')
  .replace(/\s*```$/, '');
try { return JSON.parse(cleaned); } catch { return {}; }
```

## The regex fallback safety net

When the LLM call throws, or its decision is unusable (`interpret()` returns `null`), `route()` calls your `fallback`. Supply one as a deterministic last line of defense; it returns a `RouteResult` or `null`:

```ts
const convoy = createConvoy({
  provider: openaiProvider(),
  agents: [/* … */],
  routerOptions: {
    fallback: (message) =>
      /refund|invoice/i.test(message)
        ? { type: 'agent', agentId: 'billing' }
        : null,
  },
});
```

If `fallback` is absent or returns `null`, the router falls back to `{ type: 'missing', intent: 'unclassified message' }`. This `try/catch` means a provider hiccup degrades gracefully instead of throwing out of `run()`.

## The missing-capability feedback loop

`missing` is the product-telemetry signal: "what do users want that I can't do yet?" On a `missing` route the pipeline invokes the optional `onMissingCapability` hook before replying, so you can log demand:

```ts
const convoy = createConvoy({
  provider: openaiProvider(),
  agents: [/* … */],
  hooks: {
    onMissingCapability: async (info, ctx) => {
      // info: { intent, suggestedAgent?, message, sessionId }
      await db.featureRequests.insert({
        intent: info.intent,
        suggestedAgent: info.suggestedAgent,
        sessionId: ctx.sessionId,
      });
    },
  },
});
```

The user still gets a coherent reply (`messages.missingCapability`, overridable for i18n), the turn is persisted, and `outcome` is `'missing'`.

## Follow-up routing via history

The router receives recent history so multi-turn threads keep landing on the same agent. The pipeline passes the loaded history into `route()`; `buildHistoryContext()` takes the last `historyWindow` user/assistant messages (default 4), truncates each to 200 chars, and tags assistant turns with the agent that produced them:

```
Recent context:
[user]: my card was charged twice
[assistant(billing)]: I can look into that refund…
```

Rule 4 of the router prompt tells the model to keep routing follow-ups to that same agent. Tune the window via `routerOptions.historyWindow`.

## Forcing an agent (bypassing the router)

Pass `agent` to `run()` to skip routing entirely — no LLM call, no catalog, straight to authorization and the loop. This is how you invoke `routable: false` background agents, or pin a known intent:

```ts
await convoy.run({
  message: 'Generate tonight\'s report',
  sessionId: 'cron',
  agent: 'nightly-report', // bypasses the router
});
```

If the forced id isn't registered, `run()` returns `outcome: 'error'` with `messages.unknownAgent(id)` — it does not fall back to routing.

## Custom router

`createConvoy` builds the default router from your agents automatically. For full control, build one with `createRouter` and pass it as `router` (this overrides `routerOptions`):

```ts
import { createRouter, createConvoy, openaiProvider } from 'convoy-ai';

const provider = openaiProvider();
const agents = [/* … */];

const router = createRouter({
  agents,
  provider,
  model: 'fast',
  assistantName: 'Ada',
  instructions: 'Prefer the billing agent for anything money-related.',
  historyWindow: 6,
  fallback: (m) => (/^hi\b/i.test(m) ? { type: 'direct', reply: 'Hello!' } : null),
});

const convoy = createConvoy({ provider, agents, router });
```

A `Router` exposes `route(message, history?, { signal? }?)` and a readonly `agentIds`, so you can also call it standalone outside the pipeline. The `instructions` string is appended to the built-in router prompt; `assistantName` is the persona used in `direct` replies.

## Events

When you pass `onEvent`, the routing decision surfaces as a `route` event before any agent work ([src/streaming/events.ts](../src/streaming/events.ts)):

```ts
await convoy.run({
  message: 'I want a refund',
  sessionId: 'u1',
  onEvent: (e) => {
    if (e.type === 'route') console.log(e.payload);
    // { outcome: 'agent', agentId: 'billing' }
    // { outcome: 'missing', intent: '…' }
    // { outcome: 'direct' }
  },
});
```
