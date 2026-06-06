/**
 * Convoy full example — the adapter pattern.
 *
 * Two interchangeable payment connectors behind one interface. Adding a third
 * is a new file plus one array entry; no agent or tool changes. Which one is
 * "active" is decided by your own `isActive` predicate — here, a list of
 * connected providers carried on the run context.
 */

import { defineAdapter, type Adapter } from '../../src/index.js';

/** The context our adapters inspect to decide if they are active. */
export interface PaymentCtx {
  /** Provider ids the current workspace has connected. */
  connected: string[];
}

/** The domain methods every payment adapter exposes. */
export interface PaymentMethods {
  getBalance(): Promise<{ currency: string; amount: number }>;
}

export type PaymentAdapter = Adapter<PaymentCtx, PaymentMethods>;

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
