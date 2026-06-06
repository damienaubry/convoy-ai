# Adapters

Plug-and-play external integrations: an adapter declares whether it's active for a context and exposes whatever methods your tools call — adding a connector is one file plus one array entry, with zero core changes.

## The contract

Every adapter is an `AdapterBase<Ctx>` plus your own domain methods. See [src/adapters/base.ts](../src/adapters/base.ts).

```ts
interface AdapterBase<Ctx> {
  id: string;                              // stable, e.g. 'stripe'
  label: string;                           // human label for prompts
  isActive(ctx: Ctx): boolean | Promise<boolean>;
}

type Adapter<Ctx, Extra extends object = Record<string, unknown>> = AdapterBase<Ctx> & Extra;
```

`isActive` is **your** predicate. Convoy never inspects a database, a connection table, or an OAuth store — you decide, per context, whether a connector is usable. That keeps adapters decoupled from any persistence model: the context can be a list of connected provider ids, a feature flag, a tenant row you already loaded, anything.

## `defineAdapter`

An identity helper that preserves the method-surface type so `resolveAdapter` returns something fully typed.

```ts
import { defineAdapter, type Adapter } from 'convoy-ai';

interface PaymentCtx { connected: string[] }
interface PaymentMethods { getBalance(): Promise<{ currency: string; amount: number }> }
type PaymentAdapter = Adapter<PaymentCtx, PaymentMethods>;

export const stripeAdapter: PaymentAdapter = defineAdapter<PaymentCtx, PaymentAdapter>({
  id: 'stripe',
  label: 'Stripe (online payments)',
  isActive: (ctx) => ctx.connected.includes('stripe'),
  async getBalance() {
    return { currency: 'USD', amount: 4210.55 };
  },
});

export const paypalAdapter: PaymentAdapter = defineAdapter<PaymentCtx, PaymentAdapter>({
  id: 'paypal',
  label: 'PayPal',
  isActive: (ctx) => ctx.connected.includes('paypal'),
  async getBalance() {
    return { currency: 'USD', amount: 980.0 };
  },
});

export const PAYMENT_ADAPTERS: PaymentAdapter[] = [stripeAdapter, paypalAdapter];
```

This is the worked example from [examples/full/adapters.ts](../examples/full/adapters.ts). Two interchangeable payment connectors behind one interface. Adding a third — say `wiseAdapter` — is a new object and one entry in `PAYMENT_ADAPTERS`. No agent or tool changes.

## Resolving active adapters

Three resolvers, all async, all taking `(adapters, ctx)`:

```ts
import { resolveAdapter, resolveAllAdapters, listActiveLabels } from 'convoy-ai';

// First active adapter, or null. isActive checks run in declared order.
const active = await resolveAdapter(PAYMENT_ADAPTERS, { connected: ['stripe'] });
// → stripeAdapter

// Every active adapter (e.g. to aggregate across connectors).
const all = await resolveAllAdapters(PAYMENT_ADAPTERS, { connected: ['stripe', 'paypal'] });
// → [stripeAdapter, paypalAdapter]

// Labels of all active adapters — for a dynamic system prompt.
const labels = await listActiveLabels(PAYMENT_ADAPTERS, { connected: ['paypal'] });
// → ['PayPal']
```

- `resolveAdapter` returns the **first** match (order matters — list your preferred connector first), or `null` if none are active.
- `resolveAllAdapters` evaluates every `isActive` in parallel and returns all that pass.
- `listActiveLabels` is `resolveAllAdapters` mapped to `.label`, ready to drop into a prompt.

## Recommended wiring: lazy `context()` + tools

Don't resolve adapters at module load and don't resolve them on every run. Wire them through an agent's lazy `context()`, which runs **only when that agent is selected** and merges its return into `ctx.data`. Tools then read the resolved adapter off `ctx.data`. From [examples/full/agents.ts](../examples/full/agents.ts):

```ts
import { defineAgent, defineTool, resolveAdapter, listActiveLabels } from 'convoy-ai';
import { PAYMENT_ADAPTERS, type PaymentAdapter, type PaymentCtx } from './adapters.js';

interface AppData extends PaymentCtx {
  userId: string;
  payments?: PaymentAdapter | null; // filled in by the lazy context below
}

export const billing = defineAgent<AppData>({
  id: 'billing',
  model: 'smart',
  describe: 'Account balance, invoices, payments and refunds',
  // Runs only when the router picks `billing`. Resolves the active connector
  // and a human label of every connected source, both into ctx.data.
  context: async (ctx) => ({
    payments: await resolveAdapter(PAYMENT_ADAPTERS, ctx.data),
    sources: await listActiveLabels(PAYMENT_ADAPTERS, ctx.data),
  }),
  instructions: (ctx) => {
    const sources = (ctx.data as AppData & { sources?: string[] }).sources ?? [];
    return [
      'You are a billing agent. Be precise about money.',
      sources.length
        ? `Connected payment sources: ${sources.join(', ')}.`
        : 'No payment source connected.',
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
```

What each piece buys you:

- **`context()` is lazy** — the `isActive` checks (which may hit network or a DB) run once per relevant run, only for the agent that needs them, not for every agent in the fleet.
- **`ctx.data.payments`** is the resolved `PaymentAdapter | null`. The `get_balance` tool calls `ctx.data.payments.getBalance()` without knowing or caring whether that's Stripe or PayPal.
- **`sources`** drives the dynamic system prompt so the model knows which connectors exist before it tries to use one.

The host passes the raw context in `run({ ..., data })` — e.g. `{ userId, connected: ['stripe'] }`. The lazy `context()` enriches it with the resolved adapter; `isActive` reads the `connected` list off that same `ctx.data`.

## Adding a connector

1. New file (or object): `defineAdapter({ id, label, isActive, ...methods })`.
2. One array entry: push it into your adapter list (`PAYMENT_ADAPTERS`).

That's it. The agent's `context()`, its `instructions`, and every tool that calls `getBalance()` keep working unchanged — the new connector is just another candidate that `resolveAdapter` may now return. Add a connector = one file + one array entry, zero core changes.
