/**
 * Convoy — autonomous batch worker (NO chat, NO human in the loop).
 *
 * The most non-conversational use of Convoy: a backend job that triages a batch
 * of inbound support tickets. The agents ARE the categories, so the router's
 * choice IS the classification — there is no separate classifier model, no
 * prompt to hand-sync, and the "unknown category" signal falls out for free as
 * the router's `missing` outcome.
 *
 * What it shows:
 *   - run({ message, sessionId, data }) called programmatically in a loop —
 *     one session per ticket, results collected into a structured array;
 *   - a category agent's TOOL (`set_priority`) writing back into the run's data,
 *     which the worker reads after the run completes;
 *   - the `onMissingCapability` hook feeding a backlog of tickets no category
 *     covers (e.g. "deliver to the ISS");
 *   - cost AGGREGATION across the whole batch (sum of per-run costUsd);
 *   - a clean end-of-run summary table — this is a report, not a transcript.
 *
 * Runs with OR without an API key:
 *   - With a key, it uses the real provider:
 *       ANTHROPIC_API_KEY=sk-... npx tsx examples/worker/index.ts
 *       OPENAI_API_KEY=sk-...    npx tsx examples/worker/index.ts
 *   - With no key, a deterministic MOCK provider keyword-classifies each ticket
 *     and returns a canned reply, so the demo is meaningful fully offline.
 *     Output is labelled "(mock)" in that case:
 *       npx tsx examples/worker/index.ts
 */

import {
  createConvoy,
  defineAgent,
  defineTool,
  type Hooks,
  type Provider,
  type CompletionRequest,
  type CompletionResult,
  type ProviderStreamEvent,
  type ToolCall,
} from '../../src/index.js';
import { TICKETS } from './tickets.js';

// ── Per-ticket data carried through the run ─────────────────────────────────────
// The agent's tool writes `priority` here; the worker reads it back afterwards.
interface TicketData extends Record<string, unknown> {
  priority?: 'low' | 'normal' | 'high' | 'urgent';
}

const CATEGORIES = ['refund', 'technical', 'sales', 'feedback'] as const;
type Category = (typeof CATEGORIES)[number];

// ── The categories, expressed as agents ─────────────────────────────────────────
// `describe` is what the router reads to classify; `instructions` shape the reply.
const set_priority = defineTool<TicketData, { level: TicketData['priority'] }>({
  name: 'set_priority',
  description: 'Record the triage priority for this ticket.',
  parameters: {
    type: 'object',
    properties: {
      level: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
    },
    required: ['level'],
  },
  // Mutating ctx.data is how a tool hands a value back to the host. The worker
  // reads ctx.data.priority after run() returns (same object reference).
  execute: ({ level }, ctx) => {
    ctx.data.priority = level ?? 'normal';
    return { recorded: ctx.data.priority };
  },
});

const refund = defineAgent<TicketData>({
  id: 'refund',
  model: 'fast',
  describe: 'Refunds, double charges, chargebacks and money-back requests.',
  instructions:
    'You handle refund tickets. Call set_priority (urgent for double charges/fraud, ' +
    'else normal), then draft a short, empathetic suggested reply. No greeting boilerplate.',
  tools: [set_priority],
});

const technical = defineAgent<TicketData>({
  id: 'technical',
  model: 'fast',
  describe: 'Bugs, crashes, errors, outages and other technical problems.',
  instructions:
    'You handle technical tickets. Call set_priority (urgent for crashes/outages, ' +
    'else high), then draft a concise suggested reply acknowledging the issue and next step.',
  tools: [set_priority],
});

const sales = defineAgent<TicketData>({
  id: 'sales',
  model: 'fast',
  describe: 'Pricing, plans, demos, upgrades and pre-sale questions from prospects.',
  instructions:
    'You handle sales tickets. Draft a short, helpful suggested reply that moves the deal ' +
    'forward (offer a demo / pricing call). Keep it to two sentences.',
});

const feedback = defineAgent<TicketData>({
  id: 'feedback',
  model: 'fast',
  describe: 'Praise, compliments, thanks and general product feedback.',
  instructions:
    'You handle feedback tickets. Draft a brief, warm thank-you reply. One or two sentences.',
});

// ── A structured result per ticket (this is the worker's output) ────────────────
interface TriageResult {
  id: string;
  category: string; // res.agentId — the chosen category, or 'router' for non-agent outcomes
  outcome: string; // 'agent' | 'missing' | 'direct' | ...
  priority: TicketData['priority'] | '-';
  reply: string;
  costUsd: number | null;
}

async function main(): Promise<void> {
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
  // Provider: real if a key is set, else the deterministic offline mock.
  const provider: Provider | 'anthropic' | 'openai' = hasKey
    ? process.env.ANTHROPIC_API_KEY
      ? 'anthropic'
      : 'openai'
    : mockProvider();
  const label = hasKey ? '' : ' (mock)';

  // Tickets the router can't categorize get parked here for a human later.
  const backlog: { id: string; intent: string; body: string }[] = [];

  const hooks: Hooks<TicketData> = {
    onMissingCapability: (info) => {
      backlog.push({ id: info.sessionId, intent: info.intent, body: info.message });
    },
  };

  const convoy = createConvoy<TicketData>({
    agents: [refund, technical, sales, feedback],
    provider,
    hooks,
  });

  console.log(`\nTriaging ${TICKETS.length} tickets${label}…\n`);

  const results: TriageResult[] = [];

  // Sequential is plenty for a demo; swap to Promise.all for real concurrency
  // (each ticket already has its own sessionId, so they don't interfere).
  for (const ticket of TICKETS) {
    const data: TicketData = {};
    const res = await convoy.run({
      message: ticket.body,
      sessionId: ticket.id,
      data, // the tool mutates this; we read data.priority back below
    });

    results.push({
      id: ticket.id,
      category: res.agentId,
      outcome: res.outcome,
      priority: res.outcome === 'agent' ? data.priority ?? 'normal' : '-',
      reply: oneLine(res.content),
      costUsd: res.costUsd,
    });
  }

  // ── Summary table ─────────────────────────────────────────────────────────────
  console.table(
    results.map((r) => ({
      id: r.id,
      category: r.category,
      outcome: r.outcome,
      priority: r.priority,
      cost: r.costUsd != null ? `$${r.costUsd.toFixed(6)}` : 'n/a',
      reply: r.reply.length > 60 ? `${r.reply.slice(0, 57)}…` : r.reply,
    })),
  );

  // ── Aggregate cost across the batch ───────────────────────────────────────────
  const total = results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
  const priced = results.filter((r) => r.costUsd != null).length;
  console.log(
    `\nBatch cost${label}: $${total.toFixed(6)} across ${priced}/${results.length} priced runs.`,
  );

  // ── Backlog (tickets no category handled) ─────────────────────────────────────
  if (backlog.length) {
    console.log(`\nBacklog — ${backlog.length} unhandled ticket(s):`);
    for (const b of backlog) {
      console.log(`  • ${b.id}: ${b.intent} — "${oneLine(b.body)}"`);
    }
  } else {
    console.log('\nBacklog: empty — every ticket was categorized.');
  }
}

/** Collapse whitespace so a reply fits on one table row. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// ────────────────────────────────────────────────────────────────────────────────
// Mock provider — deterministic, offline, keyword-based.
//
// Implements the Provider interface so Convoy can run with no API key:
//   - complete() answers the router's forced `select_route` tool. It keyword-
//     classifies the ticket to a category (or to a missing/direct outcome) and
//     returns the decision as the tool call's args — exactly the shape the
//     router reads.
//   - stream() drives the agent loop: it emits a canned one-line reply, and for
//     refund/technical it also emits a `set_priority` tool call so the worker's
//     "priority" column is populated. The second pass (after the tool result)
//     just yields the final text.
//
// resolveModel maps 'fast' to a model present in DEFAULT_PRICING, so costUsd is a
// real (non-null) number offline — letting the demo show cost aggregation.
// ────────────────────────────────────────────────────────────────────────────────
function mockProvider(): Provider {
  const FAST_MODEL = 'claude-haiku-4-5'; // priced in DEFAULT_PRICING → costUsd non-null

  const REPLIES: Record<Category, string> = {
    refund:
      'Thanks for flagging the double charge — I can see the duplicate and have queued the refund; it lands in 3–5 business days.',
    technical:
      "Sorry about the crash — we've logged it with the error code and our engineers are on it. A patched build is rolling out shortly.",
    sales:
      "Happy to help your team evaluate — I'll set up a short demo and share volume pricing for 40 seats. What times work this week?",
    feedback:
      "Thank you so much — the team will be thrilled to hear the new dashboard and dark mode landed well!",
  };

  function classify(text: string): Category | 'missing' | 'direct' {
    const t = text.toLowerCase();
    if (/\b(hi|hello|hey|good morning|good afternoon|just saying)\b/.test(t)) return 'direct';
    if (/\b(refund|charged|charge|chargeback|money back|double|billed|invoice)\b/.test(t))
      return 'refund';
    if (/\b(crash|error|bug|broken|white screen|outage|down|code 500|not working)\b/.test(t))
      return 'technical';
    if (/\b(pricing|price|plan|demo|quote|upgrade|seats|team|evaluat|volume)\b/.test(t))
      return 'sales';
    if (/\b(love|great|gorgeous|thank|thanks|awesome|nice|improvement|amazing)\b/.test(t))
      return 'feedback';
    return 'missing';
  }

  function priorityFor(category: Category, text: string): TicketData['priority'] {
    const t = text.toLowerCase();
    if (category === 'refund') return /\b(double|fraud|twice)\b/.test(t) ? 'urgent' : 'normal';
    if (category === 'technical') return /\b(crash|outage|down|500)\b/.test(t) ? 'urgent' : 'high';
    return 'normal';
  }

  const usage = (prompt: number, completion: number) => ({
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
  });

  return {
    name: 'mock',
    resolveModel: (alias) => (alias === 'fast' || alias === 'smart' ? FAST_MODEL : alias),

    // The router forces tool 'select_route'; answer with the classification.
    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const userText = lastUserText(req);
      const decision = classify(userText);

      const args: Record<string, unknown> =
        decision === 'missing'
          ? { missingCapability: 'out-of-scope logistics request', suggestedAgent: 'logistics' }
          : decision === 'direct'
            ? { directReply: 'Hi there! How can the support team help you today?' }
            : { agentId: decision };

      const toolCalls: ToolCall[] = [{ id: 'route_0', name: 'select_route', args }];
      return {
        content: '',
        toolCalls,
        usage: usage(estimateTokens(userText) + 40, 12),
        model: req.model,
      };
    },

    // The agent loop streams here. On the first pass we optionally request
    // set_priority; on the pass after the tool result we just answer.
    async *stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent> {
      const category = (req.system ? agentFromSystem(req.system) : 'feedback') as Category;
      const userText = firstUserText(req);
      const alreadyCalledTool = req.messages.some((m) => m.role === 'tool');
      const wantsTool =
        !alreadyCalledTool && (category === 'refund' || category === 'technical');

      if (wantsTool) {
        const level = priorityFor(category, userText);
        const toolCall: ToolCall = { id: 'prio_0', name: 'set_priority', args: { level } };
        yield { type: 'tool_call', toolCall };
        yield {
          type: 'done',
          result: {
            content: '',
            toolCalls: [toolCall],
            usage: usage(estimateTokens(userText) + 30, 8),
            model: req.model,
          },
        };
        return;
      }

      const reply = REPLIES[category] ?? REPLIES.feedback;
      // Stream the reply in a couple of chunks to exercise the text path.
      const mid = Math.ceil(reply.length / 2);
      yield { type: 'text', delta: reply.slice(0, mid) };
      yield { type: 'text', delta: reply.slice(mid) };
      yield {
        type: 'done',
        result: {
          content: reply,
          toolCalls: [],
          usage: usage(estimateTokens(userText) + 60, estimateTokens(reply)),
          model: req.model,
        },
      };
    },
  };

  // The router puts the ticket first in the single user message; the agent loop
  // appends the user message after history. Both helpers just grab the text.
  function lastUserText(req: CompletionRequest): string {
    for (let i = req.messages.length - 1; i >= 0; i--) {
      const m = req.messages[i];
      if (m?.role === 'user' && m.content) return m.content;
    }
    return '';
  }
  function firstUserText(req: CompletionRequest): string {
    const m = req.messages.find((msg) => msg.role === 'user' && msg.content);
    return m?.content ?? '';
  }
  // Recover the category from the agent's system prompt (each mentions its kind).
  function agentFromSystem(system: string): Category {
    const s = system.toLowerCase();
    if (s.includes('refund')) return 'refund';
    if (s.includes('technical')) return 'technical';
    if (s.includes('sales')) return 'sales';
    return 'feedback';
  }
  function estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
