/**
 * Convoy — interactive CLI chat example.
 *
 * A real multi-agent terminal app: three agents over fake "databases", LLM
 * routing, tool calls, streamed answers, session memory and per-turn cost.
 *
 *   ANTHROPIC_API_KEY=sk-... npm run example:cli      # or OPENAI_API_KEY
 *
 * A `.env` at the repo root (ANTHROPIC_API_KEY=… / OPENAI_API_KEY=…) is loaded
 * automatically. Try:
 *   "where is order o123?"        → support agent + lookup_order tool
 *   "refund o123"                 → billing agent
 *   "book a demo friday 3pm"      → scheduler agent
 *   "and list my meetings"        → follow-up stays on scheduler (session memory)
 *   "what's the capital of Mali?" → router answers directly (no agent)
 *   "translate this to Klingon"   → missing capability (logged to /backlog)
 */

import readline from 'node:readline';
import { createConvoy, defineAgent, defineTool, memoryStore, type Hooks } from '../../src/index.js';

// In your own project the import is simply: import { … } from 'convoy-ai'

const provider = process.env.ANTHROPIC_API_KEY
  ? 'anthropic'
  : process.env.OPENAI_API_KEY
    ? 'openai'
    : null;

if (!provider) {
  console.error('Set ANTHROPIC_API_KEY or OPENAI_API_KEY, then: npm run example:cli');
  process.exit(1);
}

// ── fake "databases" the tools read/write ─────────────────────────────────────
const ORDERS: Record<string, { status: string; total: number; refunded?: boolean }> = {
  o123: { status: 'shipped', total: 49.9 },
  o456: { status: 'processing', total: 120 },
};
const MEETINGS: { title: string; when: string }[] = [];

// ── agents ────────────────────────────────────────────────────────────────────
const support = defineAgent({
  id: 'support',
  model: 'fast',
  describe: 'Order status, shipping, tracking and returns',
  instructions: 'You are a concise, warm customer-support agent. Use tools to look things up; never invent order data.',
  tools: [
    defineTool({
      name: 'lookup_order',
      description: 'Look up one order by id',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: ({ id }: { id: string }) => ORDERS[id] ?? { error: 'order not found' },
    }),
    defineTool({
      name: 'list_orders',
      description: 'List all order ids',
      parameters: { type: 'object', properties: {} },
      execute: () => Object.keys(ORDERS),
    }),
  ],
});

const billing = defineAgent({
  id: 'billing',
  model: 'smart',
  describe: 'Refunds, invoices, payments and charges',
  instructions: 'You handle billing. Confirm amounts. Only refund orders that exist and are not already refunded.',
  tools: [
    defineTool({
      name: 'issue_refund',
      description: 'Refund an order by id',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: ({ id }: { id: string }) => {
        const o = ORDERS[id];
        if (!o) return { error: 'order not found' };
        if (o.refunded) return { error: 'already refunded' };
        o.refunded = true;
        return { refunded: true, id, amount: o.total };
      },
    }),
  ],
});

const scheduler = defineAgent({
  id: 'scheduler',
  model: 'fast',
  describe: 'Book, list and cancel meetings, demos and reminders',
  instructions: 'You manage the calendar. After booking, confirm the title and time.',
  tools: [
    defineTool({
      name: 'book_meeting',
      description: 'Book a meeting',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, when: { type: 'string' } },
        required: ['title', 'when'],
      },
      execute: ({ title, when }: { title: string; when: string }) => {
        MEETINGS.push({ title, when });
        return { booked: true, title, when };
      },
    }),
    defineTool({
      name: 'list_meetings',
      description: 'List upcoming meetings',
      parameters: { type: 'object', properties: {} },
      execute: () => (MEETINGS.length ? MEETINGS : 'no meetings booked'),
    }),
  ],
});

// ── hooks: a tiny product backlog of unmet requests ───────────────────────────
const backlog: string[] = [];
const hooks: Hooks = {
  onMissingCapability: (info) => {
    backlog.push(info.intent);
  },
};

const memory = memoryStore();
const convoy = createConvoy({ agents: [support, billing, scheduler], provider, memory, hooks });

// ── terminal UI ───────────────────────────────────────────────────────────────
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const SESSION = 'cli-session';

console.log(bold(`\nConvoy CLI demo`) + dim(`  ·  provider: ${provider}  ·  agents: support, billing, scheduler`));
console.log(dim('Commands: /reset (clear memory) · /backlog · /exit\n'));

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const prompt = () => {
  rl.setPrompt(cyan('you ▸ '));
  rl.prompt();
};
prompt();

for await (const lineRaw of rl) {
  const line = lineRaw.trim();
  if (!line) { prompt(); continue; }
  if (line === '/exit') break;
  if (line === '/reset') { await memory.clear(SESSION); console.log(dim('· memory cleared\n')); prompt(); continue; }
  if (line === '/backlog') { console.log(dim(`· backlog: ${backlog.length ? backlog.join(' | ') : '(empty)'}\n`)); prompt(); continue; }

  process.stdout.write('\n');
  try {
    const res = await convoy.run({
      message: line,
      sessionId: SESSION,
      onChunk: (text) => process.stdout.write(text),
    });
    const cost = res.costUsd != null ? `$${res.costUsd.toFixed(6)}` : '—';
    const tools = res.toolsUsed.length ? ` · tools: ${res.toolsUsed.join(', ')}` : '';
    process.stdout.write(dim(`\n\n[${res.agentId} · ${res.outcome}${tools} · ${cost}]\n\n`));
  } catch (err) {
    console.error(dim(`\n· error: ${(err as Error).message}\n`));
  }
  prompt();
}

rl.close();
console.log(dim('\nbye 👋\n'));
