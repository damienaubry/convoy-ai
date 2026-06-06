/**
 * Convoy — hooks (optional middleware).
 *
 * Cross-cutting concerns are opt-in callbacks, not machinery woven through the
 * pipeline. Authorization, the missing-capability sink, and usage/cost
 * accounting are all hooks: omit them and they cost nothing; supply them to
 * gate access, feed a product backlog, or meter spend.
 */

import type { Usage } from '../types.js';
import type { RunContext } from '../core/tools.js';

export interface AuthorizeResult {
  allowed: boolean;
  /** Optional human-readable reason shown when denied. */
  reason?: string;
}

export interface MissingCapabilityInfo {
  /** Short description of the unmet need the router detected. */
  intent: string;
  /** Optional agent name the router suggested would fit. */
  suggestedAgent?: string;
  message: string;
  sessionId: string;
}

export interface UsageInfo {
  agentId: string;
  /** Concrete model used. */
  model: string;
  sessionId: string;
}

export interface Hooks<D = Record<string, unknown>> {
  /**
   * Decide whether the selected agent may run. Return `{ allowed: false }` to
   * block. This is the seam for plan/entitlement/RBAC — kept entirely outside
   * the core so the framework carries no access-control opinion.
   */
  authorize?(agentId: string, ctx: RunContext<D>): AuthorizeResult | Promise<AuthorizeResult>;

  /**
   * Called when the router finds no agent for a message. Persist it to turn
   * unmet demand into a prioritizable backlog. Should not throw.
   */
  onMissingCapability?(info: MissingCapabilityInfo, ctx: RunContext<D>): void | Promise<void>;

  /**
   * Called once per run with token usage and estimated cost. Wire it to your
   * metering / observability. Should not throw.
   */
  onUsage?(usage: Usage, costUsd: number | null, info: UsageInfo): void | Promise<void>;
}
