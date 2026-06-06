/**
 * Convoy — adapters.
 *
 * Plug-and-play external integrations. An adapter declares whether it is active
 * for a given context and exposes whatever methods your tools call. Adding a
 * connector is one file plus one array entry — the core never changes.
 *
 * Unlike the pattern this distills, activeness is YOUR predicate (`isActive`),
 * so adapters are decoupled from any database or connection model.
 */

export interface AdapterBase<Ctx> {
  /** Stable id, e.g. `'stripe'`. */
  id: string;
  /** Human label, used when describing active sources to an agent's prompt. */
  label: string;
  /** Is this connector usable for the given context? */
  isActive(ctx: Ctx): boolean | Promise<boolean>;
}

/** An adapter: the base contract plus any domain methods your tools call. */
export type Adapter<Ctx, Extra extends object = Record<string, unknown>> = AdapterBase<Ctx> & Extra;

/** Define an adapter. Identity helper that preserves the method surface type. */
export function defineAdapter<Ctx, A extends AdapterBase<Ctx>>(adapter: A): A {
  return adapter;
}

/** Return the first active adapter, or `null`. Active checks run in order. */
export async function resolveAdapter<Ctx, A extends AdapterBase<Ctx>>(
  adapters: A[],
  ctx: Ctx,
): Promise<A | null> {
  for (const adapter of adapters) {
    if (await adapter.isActive(ctx)) return adapter;
  }
  return null;
}

/** Return every active adapter (e.g. to aggregate across connectors). */
export async function resolveAllAdapters<Ctx, A extends AdapterBase<Ctx>>(
  adapters: A[],
  ctx: Ctx,
): Promise<A[]> {
  const checks = await Promise.all(adapters.map((a) => Promise.resolve(a.isActive(ctx))));
  return adapters.filter((_, i) => checks[i]);
}

/** Labels of all active adapters — handy for an agent's dynamic system prompt. */
export async function listActiveLabels<Ctx, A extends AdapterBase<Ctx>>(
  adapters: A[],
  ctx: Ctx,
): Promise<string[]> {
  const active = await resolveAllAdapters(adapters, ctx);
  return active.map((a) => a.label);
}
