# Session memory

Conversation memory in Convoy is a single pluggable `Store` interface, keyed by `sessionId`, that every tier (in-process, Redis, tiered) implements over one canonical `Message` shape.

## The `Store` interface

A store is four async methods. The pipeline never imports a database — it just holds a `Store`. See [src/memory/base.ts](../src/memory/base.ts).

```ts
interface Store {
  load(sessionId: string): Promise<Message[]>;        // history, oldest first; never throws
  append(sessionId: string, messages: Message[]): Promise<void>; // add + trim to window
  save(sessionId: string, messages: Message[]): Promise<void>;   // replace wholesale
  clear(sessionId: string): Promise<void>;            // drop a session
}
```

`load` and `append` are the hot path of every turn. `save` exists to warm a cold start (replace the whole history at once); `clear` drops a session. Everything is keyed by `sessionId` — there is no global state and no cross-session leakage.

## One canonical `Message`

Every tier stores the exact same provider-neutral shape. There is no Redis schema vs. in-memory schema — providers translate to/from their wire format internally. See [src/types.ts](../src/types.ts).

```ts
interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;        // null for an assistant turn that is only tool calls
  toolCalls?: ToolCall[];        // on assistant messages that requested tools
  toolCallId?: string;           // on tool messages: the call this answers
  name?: string;                 // on tool messages: the tool name, for readability
  agentId?: string;              // which agent produced this turn (stored in memory)
}
```

## What gets persisted per turn

The pipeline persists on **every** outcome — agent reply, direct router reply, missing capability, blocked, or error — so the conversation stays coherent. A turn is the `user` message plus the final `assistant` message, tagged with the producing `agentId`. See `persist()` in [src/core/pipeline.ts](../src/core/pipeline.ts).

```ts
await memory.append(sessionId, [
  { role: 'user', content: userMessage },
  { role: 'assistant', content, agentId }, // agentId is the agent's id, or 'router' / 'gate' / 'error'
]);
```

Note what is **not** persisted by default: intermediate tool-call / tool-result messages from inside the agent loop are not appended to session memory. Only the user message and the final assistant text are stored.

## `memoryStore` — in-process (dev/test)

An LRU + TTL `Map`. Zero dependencies; good for development, tests, and single-process deployments. Not durable and not shared across processes. See [src/memory/memory.ts](../src/memory/memory.ts).

```ts
import { createConvoy, memoryStore } from 'convoy-ai';

const convoy = createConvoy({
  agents,
  provider,
  memory: memoryStore({
    maxMessages: 20,   // per-session message window (default 20)
    ttlMs: 60 * 60_000, // entry TTL in ms (default 1 hour)
    maxSessions: 5000, // LRU cap before evicting the oldest (default 5000)
  }),
});
```

`createConvoy` defaults `memory` to `memoryStore()` when you pass nothing, so memory works out of the box. Expired entries are swept lazily on write plus on a low-frequency unref'd timer, so memory never blocks the request path or pins the event loop open.

## `redisStore` — durable, shared (prod)

Duck-typed against a minimal client, so Convoy bundles no Redis library: bring your own `ioredis` or `node-redis`. History is one JSON blob per session with an `EX` TTL. See [src/memory/redis.ts](../src/memory/redis.ts).

```ts
import Redis from 'ioredis';
import { createConvoy, redisStore } from 'convoy-ai';

const redis = new Redis(process.env.REDIS_URL!);

const convoy = createConvoy({
  agents,
  provider,
  memory: redisStore(redis, {
    maxMessages: 20,           // window (default 20)
    ttlSeconds: 60 * 60,       // TTL in seconds (default 1 hour)
    prefix: 'convoy:session:', // key prefix (default 'convoy:session:')
  }),
});
```

The client only needs three methods — anything matching this fits:

```ts
interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
}
```

The TTL is refreshed on every write via the positional `EX seconds` form, which both `ioredis` and `node-redis` accept. A malformed or missing blob reads back as `[]` rather than throwing.

## `tieredStore` — hot cache over a durable cold store

Fronts a durable **cold** store (your database) with a fast **hot** store (e.g. Redis). On a cold start the hot tier is empty, so `load` hydrates from cold and re-warms hot via `hot.save(...)`. Writes (`append`, `save`, `clear`) go to **both** tiers in parallel. See [src/memory/tiered.ts](../src/memory/tiered.ts).

```ts
import { createConvoy, tieredStore, redisStore } from 'convoy-ai';

const convoy = createConvoy({
  agents,
  provider,
  memory: tieredStore(
    redisStore(redis),     // hot: fast, can be evicted
    myDatabaseStore,       // cold: durable source of truth (your custom Store)
    { tolerateHotErrors: true }, // default true
  ),
});
```

With `tolerateHotErrors: true` (the default), a throwing hot tier is swallowed and the cold tier serves as fallback — `load` reads cold, writes still land in cold, so nothing is silently lost. Set it to `false` to let hot-tier errors propagate (fail loud).

## Implementing a custom `Store`

Any object satisfying the four-method interface works — point it at Postgres, DynamoDB, a file, anything. Trim to your own window in `append`/`save`, and never throw from `load`/`append`.

```ts
import type { Store, Message } from 'convoy-ai';

function pgStore(db: Db, { maxMessages = 40 } = {}): Store {
  return {
    async load(sessionId) {
      const row = await db.get(sessionId);
      return row ? (JSON.parse(row.messages) as Message[]) : [];
    },
    async append(sessionId, messages) {
      const existing = await this.load(sessionId);
      await this.save(sessionId, [...existing, ...messages]);
    },
    async save(sessionId, messages) {
      await db.upsert(sessionId, JSON.stringify(messages.slice(-maxMessages)));
    },
    async clear(sessionId) {
      await db.delete(sessionId);
    },
  };
}
```

## No long-term / summary memory in core

Core ships short-term conversational memory only — a bounded, recency-trimmed window. There is no rolling summary, no embedding/vector recall, and no semantic retrieval built in. If you want long-term memory, implement it as a **cold `Store`** and put it behind `tieredStore`: in your cold store's `append`, asynchronously summarize or embed the history and, in `load`, prepend the recalled context as `Message`s (e.g. a `system` message) before returning. Because every tier speaks the same canonical `Message`, that recalled context flows into the agent loop with no changes to the pipeline.
