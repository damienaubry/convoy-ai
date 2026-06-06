/**
 * Convoy full example — an Express server with streaming chat.
 *
 * Demonstrates the complete framework: 5 routable agents + 1 background agent,
 * Redis sessions (falls back to in-memory), the adapter pattern, an authorize
 * gate, a missing-capability backlog, cost metering, and SSE streaming.
 *
 *   OPENAI_API_KEY=sk-... npx tsx examples/full/server.ts
 *
 *   curl -N localhost:3000/chat -H 'content-type: application/json' \
 *     -d '{"message":"where is order o123?","sessionId":"u1","userId":"admin"}'
 */

import express from 'express';
import {
  createConvoy,
  memoryStore,
  redisStore,
  type Store,
  type Hooks,
  type ConvoyEvent,
} from '../../src/index.js';
import { AGENTS, type AppData } from './agents.js';

// Use whichever key is set: Anthropic if present, otherwise OpenAI.
const provider = process.env.ANTHROPIC_API_KEY
  ? 'anthropic'
  : process.env.OPENAI_API_KEY
    ? 'openai'
    : null;

if (!provider) {
  console.error('Set ANTHROPIC_API_KEY or OPENAI_API_KEY to run this example.');
  process.exit(1);
}

// ── Memory: Redis in production, in-process for local dev ───────────────────────
let memory: Store = memoryStore();
if (process.env.REDIS_URL) {
  const { default: Redis } = await import('ioredis' as string);
  memory = redisStore(new Redis(process.env.REDIS_URL));
  console.log('[full] using Redis sessions');
}

// ── Hooks: gate, missing-capability backlog, cost metering ──────────────────────
const backlog: { intent: string; message: string }[] = [];

const hooks: Hooks<AppData> = {
  authorize: (agentId, ctx) => {
    if (agentId === 'analytics' && ctx.data.userId !== 'admin') {
      return { allowed: false, reason: 'Analytics is admin-only.' };
    }
    return { allowed: true };
  },
  onMissingCapability: (info) => {
    backlog.push({ intent: info.intent, message: info.message });
  },
  onUsage: (usage, costUsd, info) => {
    const cost = costUsd != null ? `$${costUsd.toFixed(6)}` : 'n/a';
    console.log(`[usage] ${info.agentId} · ${info.model} · ${usage.totalTokens} tok · ${cost}`);
  },
};

const convoy = createConvoy<AppData>({ agents: AGENTS, provider, memory, hooks });

// ── HTTP ────────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

// Headless API — there is no UI here (that's the `web` example). This landing
// route just documents the endpoints so a browser hit doesn't show "Cannot GET /".
app.get('/', (_req, res) => {
  const p = process.env.PORT ?? 3000;
  res.type('text/plain').send(
    [
      'Convoy full example — headless chat API (no UI; see the `web` example for a browser chat).',
      '',
      'Endpoints:',
      '  POST /chat     body: { message, sessionId, userId, connected: string[] }  → streams SSE',
      '  GET  /backlog  → requests no agent could handle',
      '',
      'Try it:',
      `  curl -N localhost:${p}/chat -H 'content-type: application/json' \\`,
      `    -d '{"message":"what is my balance?","sessionId":"u1","userId":"admin","connected":["stripe"]}'`,
      '',
      `  curl localhost:${p}/backlog`,
      '',
    ].join('\n'),
  );
});

app.post('/chat', async (req, res) => {
  const { message, sessionId = 'anon', userId = 'anon', connected = ['stripe'] } = req.body ?? {};
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');

  const send = (event: ConvoyEvent | { type: 'result'; [k: string]: unknown }) =>
    res.write(`data: ${JSON.stringify(event)}\n\n`);

  // Client disconnect → abort the LLM call (and stop billing for tokens).
  // Listen on the RESPONSE close, not req: once express.json() has read the
  // POST body, req emits 'close' immediately, which would abort the call before
  // it starts. Guard on writableFinished so a normal res.end() isn't an abort.
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });

  const result = await convoy.run({
    message,
    sessionId,
    data: { userId, connected } as AppData,
    signal: controller.signal,
    onEvent: send,
  });

  send({ type: 'result', ...result });
  res.end();
});

/** Inspect the product backlog the router accumulated from unmet requests. */
app.get('/backlog', (_req, res) => {
  res.json(backlog);
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Convoy full example on http://localhost:${port}`));
