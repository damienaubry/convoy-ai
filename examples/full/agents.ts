/**
 * Convoy full example — a fleet of five agents plus one background agent.
 *
 * Shows the full agent surface: dynamic instructions, lazy declarative context
 * (resolving an adapter only for the agent that needs it), per-message model
 * escalation, and a non-routable background agent.
 */

import { defineAgent, defineTool, resolveAdapter, listActiveLabels } from '../../src/index.js';
import { PAYMENT_ADAPTERS, type PaymentAdapter, type PaymentCtx } from './adapters.js';

/** Host-supplied run data shared by every agent in this app. */
export interface AppData extends PaymentCtx {
  userId: string;
  /** Filled in by the billing agent's lazy context. */
  payments?: PaymentAdapter | null;
}

// ── 1. Support ────────────────────────────────────────────────────────────────
const ORDERS: Record<string, { status: string; eta: string }> = {
  o123: { status: 'shipped', eta: 'tomorrow' },
  o999: { status: 'processing', eta: '3 days' },
};

export const support = defineAgent<AppData>({
  id: 'support',
  model: 'fast',
  describe: 'Order status, shipping, returns and account questions',
  instructions: 'You are a concise, friendly customer-support agent.',
  tools: [
    defineTool<AppData, { id: string }>({
      name: 'lookup_order',
      description: 'Look up an order by its id',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: ({ id }) => ORDERS[id] ?? { error: 'order not found' },
    }),
  ],
});

// ── 2. Billing (uses the adapter pattern via lazy context) ──────────────────────
export const billing = defineAgent<AppData>({
  id: 'billing',
  model: 'smart',
  describe: 'Account balance, invoices, payments and refunds',
  // Lazy context runs ONLY when this agent is selected: resolve the active
  // payment connector and a human label of all connected sources.
  context: async (ctx) => ({
    payments: await resolveAdapter(PAYMENT_ADAPTERS, ctx.data),
    sources: await listActiveLabels(PAYMENT_ADAPTERS, ctx.data),
  }),
  instructions: (ctx) => {
    const sources = (ctx.data as AppData & { sources?: string[] }).sources ?? [];
    return [
      'You are a billing agent. Be precise about money.',
      sources.length ? `Connected payment sources: ${sources.join(', ')}.` : 'No payment source connected.',
    ].join(' ');
  },
  tools: [
    defineTool<AppData>({
      name: 'get_balance',
      description: 'Return the current account balance from the active payment provider',
      parameters: { type: 'object', properties: {} },
      execute: async (_args, ctx) => {
        if (!ctx.data.payments) return { error: 'No payment provider connected.' };
        return ctx.data.payments.getBalance();
      },
    }),
  ],
});

// ── 3. Analytics (fast by default, escalates to smart for forecasts) ────────────
export const analytics = defineAgent<AppData>({
  id: 'analytics',
  model: 'fast',
  escalate: (m) => /forecast|trend|project|compare/i.test(m),
  describe: 'Business metrics: revenue, active users, conversion, forecasts',
  instructions: 'You are a data analyst. Answer with concrete numbers.',
  tools: [
    defineTool<AppData, { metric: string }>({
      name: 'get_metric',
      description: 'Fetch a business metric by name (revenue, users, conversion)',
      parameters: { type: 'object', properties: { metric: { type: 'string' } }, required: ['metric'] },
      execute: ({ metric }) => {
        const data: Record<string, unknown> = { revenue: 128400, users: 5230, conversion: 0.043 };
        return { metric, value: data[metric] ?? null };
      },
    }),
  ],
});

// ── 4. Scheduler ────────────────────────────────────────────────────────────
const MEETINGS: { title: string; when: string }[] = [];
export const scheduler = defineAgent<AppData>({
  id: 'scheduler',
  model: 'fast',
  describe: 'Schedule, list and cancel meetings and reminders',
  instructions: 'You manage the calendar. Confirm what you booked.',
  tools: [
    defineTool<AppData, { title: string; when: string }>({
      name: 'book_meeting',
      description: 'Book a meeting',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, when: { type: 'string' } },
        required: ['title', 'when'],
      },
      execute: ({ title, when }) => {
        MEETINGS.push({ title, when });
        return { booked: true, title, when };
      },
    }),
    defineTool<AppData>({
      name: 'list_meetings',
      description: 'List upcoming meetings',
      parameters: { type: 'object', properties: {} },
      execute: () => MEETINGS,
    }),
  ],
});

// ── 5. Weather ────────────────────────────────────────────────────────────────
export const weather = defineAgent<AppData>({
  id: 'weather',
  model: 'fast',
  describe: 'Current weather and short forecasts for a city',
  instructions: 'You report the weather briefly.',
  tools: [
    defineTool<AppData, { city: string }>({
      name: 'get_weather',
      description: 'Get the current weather for a city',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      execute: ({ city }) => ({ city, tempC: 21, sky: 'partly cloudy' }),
    }),
  ],
});

// ── 6. Daily digest — BACKGROUND agent (not routable from chat) ─────────────────
export const digest = defineAgent<AppData>({
  id: 'digest',
  model: 'smart',
  routable: false, // only runnable via run({ agent: 'digest' })
  describe: 'Generates a daily summary (background only)',
  instructions: 'Summarize the day in 3 bullet points.',
});

export const AGENTS = [support, billing, analytics, scheduler, weather, digest];
