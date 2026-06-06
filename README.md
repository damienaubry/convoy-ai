# Convoy

**A lightweight, production-grade framework for building multi-agent LLM systems.** Intelligent LLM routing, a uniform agent loop, provider abstraction, streaming, memory and real cost tracking — in ~2,000 lines, with zero runtime dependencies in the core.

```bash
npm install convoy-ai
```

> Extracted and distilled from a production system that routes across 30+ specialized agents. Convoy is the architecture that survived contact with reality — minus the parts that didn't.

---

## Why

Every team building a multi-agent system reinvents the same plumbing: a router to pick the right agent, a loop to call tools and feed results back, a translation layer so the same code runs on OpenAI and Anthropic, session memory, streaming, cost accounting. Most hand-rolled versions copy-paste the agent loop into every agent (where it drifts), wire up a cost table that's never actually fed real token counts, and bolt the router's agent catalog onto a second list that silently goes out of sync.

Convoy is the opposite of a kitchen-sink framework. It does the five things a multi-agent system actually needs — and does them once, correctly:

- **One** agent loop, owned by the core, with a hard step cap and end-to-end abort.
- **One** source of truth: agents describe themselves; the router reads that.
- **One** message schema across every memory tier and provider.
- **Real** cost tracking: token usage is threaded out of every call, not discarded.
- **Real** cancellation: an `AbortSignal` reaches the SDK request, so aborting stops the spend.

It is not LangChain. There are no chains, no 200 abstractions, no DSL. You write plain TypeScript.

## Features

- 🧭 **LLM router** — one cheap model call classifies each message into *route to an agent*, *log a missing capability*, or *reply directly*. Not regexes.
- 🤖 **Uniform agents** — `instructions + tools + model tier`. The reason→act→observe loop is the framework's, not yours to re-implement.
- 🔌 **Provider abstraction** — OpenAI and Anthropic behind one interface, with `fast`/`smart` model tiers. Add a vendor by implementing one interface.
- 🛠️ **Tool calling with streaming** — define a tool in four fields; results stream back as transport-agnostic events.
- 🧠 **Pluggable memory** — in-process, Redis, or a tiered combinator that warms a hot cache from a durable store. One message schema everywhere.
- 💸 **Cost tracking that works** — per-call USD estimates from real token usage, with a pricing table you control.
- 📡 **Missing-capability telemetry** — the router turns "I can't do that yet" into a prioritizable product backlog, for free.
- 🧩 **Adapter pattern** — plug-and-play external integrations: one file, one array entry, zero core changes.
- ⚡ **Per-message model escalation** — a `fast` agent escalates to `smart` only when the message warrants it. A cheap, content-aware quality dial.
- 🪶 **Zero core dependencies** — the providers are optional peers. TypeScript, ESM, strict.

## Quick start

```ts
import { createConvoy, defineAgent, defineTool } from 'convoy-ai';

const support = defineAgent({
  id: 'support',
  model: 'smart',
  describe: 'Order status, shipping and returns',          // the router reads this
  instructions: 'You are a friendly customer-support agent.',
  tools: [
    defineTool({
      name: 'lookup_order',
      description: 'Find an order by id',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: async ({ id }) => db.orders.find(id),
    }),
  ],
});

const billing = defineAgent({
  id: 'billing',
  model: 'fast',
  describe: 'Invoices, payments and refunds',
  instructions: 'You handle billing questions.',
});

const convoy = createConvoy({
  agents: [support, billing],
  provider: 'openai',                  // string shorthand (reads OPENAI_API_KEY)
});                                    // …or openaiProvider({ apiKey, models }) for full control

const result = await convoy.run({
  message: 'Where is my order #123?',
  sessionId: 'user-abc',
  onChunk: (text) => process.stdout.write(text),  // …or onEvent for the full typed stream
});

console.log(result.agentId, result.costUsd); // 'support' 0.0008…
```

That's a complete, streaming, two-agent system with routing, tool calling, memory and cost tracking. Swap `provider: 'openai'` for `'anthropic'` and it runs on Claude with no other changes.

## Core concepts

Five abstractions. Each is instantiable in a handful of lines.

| Concept | What it is |
|---|---|
| **Agent** (`defineAgent`) | Instructions (static or dynamic) + tools + a model tier + a one-line `describe` the router uses. Optional lazy `context()` and per-message `escalate()`. |
| **Tool** (`defineTool`) | `{ name, description, parameters, execute }`. One canonical shape. The return value is JSON-encoded for the model automatically. |
| **Router** (`createRouter`) | A single fast LLM call that returns one of three outcomes. Built automatically from your agents — there is no second catalog to maintain. |
| **Provider** (`openaiProvider` / `anthropicProvider`) | A vendor SDK behind a uniform, OpenAI-shaped interface. Resolves `fast`/`smart` aliases; surfaces token usage; retries transient failures. |
| **Convoy** (`createConvoy`) | The pipeline: load memory → route → authorize → run the agent loop → persist. Returns content, usage and cost; streams events along the way. |

Supporting pieces: **Memory** (`memoryStore` / `redisStore` / `tieredStore`), **Adapters** (`defineAdapter` / `resolveAdapter`), and **Hooks** (`authorize`, `onMissingCapability`, `onUsage`) — all optional.

## Examples

Five runnable examples, spanning every surface — a script, a terminal, a browser, an HTTP server, and a headless batch job:

- [`examples/basic`](examples/basic/index.ts) — two agents, in-memory sessions, one provider, ~40 lines. Run: `ANTHROPIC_API_KEY=… npm run example:basic` (or `OPENAI_API_KEY`)
- [`examples/cli`](examples/cli/chat.ts) — an interactive **terminal** chat: three agents, routing, tools, streaming, session memory, per-turn cost. Run: `ANTHROPIC_API_KEY=… npm run example:cli`
- [`examples/web`](examples/web/server.ts) — a **browser** chat app on Node's built-in HTTP server (no framework, no CDN): a self-contained HTML page that streams tokens over SSE. The "product chat" shape. Run: `ANTHROPIC_API_KEY=… npm run example:web` (or `OPENAI_API_KEY`)
- [`examples/worker`](examples/worker/index.ts) — an **autonomous batch worker**, no chat: triages a queue of support tickets, the router's choice *is* the classification, with a backlog of unhandled ones and aggregate cost. Convoy as an automation engine — **runs offline** with a built-in mock provider. Run: `npm run example:worker`
- [`examples/full`](examples/full/server.ts) — five agents + a background agent, Redis sessions, the adapter pattern, an authorize gate, a missing-capability backlog, cost metering, and an Express **server** streaming over SSE. Run: `ANTHROPIC_API_KEY=… npm run example:full` (or `OPENAI_API_KEY`)

## API reference

```ts
// Pipeline
createConvoy({ agents, provider, memory?, router?, hooks?, pricing?, messages? }) → { run, router, agents }
//   provider: 'openai' | 'anthropic' (shorthand) | a Provider instance
convoy.run({ message, sessionId, data?, agent?, signal?, onEvent?, onChunk? }) → { content, agentId, outcome, toolsUsed, steps, usage, costUsd }
//   onChunk?: (text) => void   — sugar for streaming just the answer text

// Agents & tools
defineAgent({ id, instructions, describe?, model?, tools?, context?, maxSteps?, escalate?, routable? })
defineTool({ name, description, parameters, execute })

// Router (built in automatically; exposed for custom routing)
createRouter({ agents, provider, model?, fallback?, assistantName? }) → { route, agentIds }

// Providers
openaiProvider({ apiKey?, models?, client? })
anthropicProvider({ apiKey?, models?, client?, maxTokens? })
estimateCost(model, usage, pricing?) → number | null

// Memory
memoryStore({ maxMessages?, ttlMs? })        // in-process LRU+TTL
redisStore(redisClient, { ttlSeconds? })     // bring your own ioredis/node-redis
tieredStore(hot, cold)                        // warm a fast cache from a durable store

// Adapters & hooks
defineAdapter({ id, label, isActive, ...methods })
resolveAdapter(adapters, ctx) → adapter | null
// hooks: { authorize?, onMissingCapability?, onUsage? }
```

Full prose docs in [`docs/`](docs/): [getting started](docs/getting-started.md) · [agents](docs/agents.md) · [routing](docs/routing.md) · [providers](docs/providers.md) · [adapters](docs/adapters.md) · [memory](docs/memory.md) · [architecture](docs/architecture.md).

## Comparison

|  | **Convoy** | LangChain | CrewAI | AutoGen |
|---|---|---|---|---|
| Core philosophy | 5 things, done well | everything, many layers | role-playing crews | conversational agents |
| Routing | LLM router, first-class | manual / agent-as-router | role assignment | group-chat manager |
| Agent loop | one owned loop | varies by abstraction | per-agent | per-agent |
| Multi-provider | OpenAI + Anthropic, one interface | many integrations | LiteLLM | many integrations |
| Cost tracking | built-in, from real usage | callbacks | partial | partial |
| Model tiers | `fast`/`smart` + escalation | manual | manual | manual |
| Runtime deps (core) | **zero** | many | several | several |
| Language | TypeScript-first | Python / TS | Python | Python |
| Bundle / surface | tiny, one-page API | large | medium | medium |

Convoy's pitch isn't "more features." It's **less framework**: opinionated, lightweight, and built from patterns that already ran in production — so you ship a multi-agent system this afternoon instead of learning an ecosystem.

When you'd reach for something else: you want a huge catalog of pre-built integrations and document loaders (LangChain), or autonomous agent-to-agent negotiation as the central abstraction (AutoGen/CrewAI). Convoy is for a server that routes user messages to the right specialist agent and gets a streamed, tool-using answer back — fast.

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). The whole codebase is small on purpose — read [`src/core/loop.ts`](src/core/loop.ts) and [`src/core/pipeline.ts`](src/core/pipeline.ts) and you'll understand most of it.

```bash
npm install
npm run typecheck
npm test          # 44 tests, no network — providers are mocked
npm run build
```

## License

[MIT](LICENSE)
