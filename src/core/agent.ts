/**
 * Convoy — agents.
 *
 * An agent is a declarative descriptor: instructions (static or dynamic), a set
 * of tools, a model tier, and — crucially — a `describe` string that is the SAME
 * source of truth the router reads. There is no second hand-synced catalog.
 *
 * Two ideas distilled from a production system are first-class here:
 *  - lazy, declarative context: `context()` runs only for the selected agent,
 *    so expensive context assembly is opt-in per agent rather than always-on;
 *  - per-message model escalation: a `fast` agent escalates to `smart` when
 *    `escalate(message)` returns true — a cheap, content-aware cost/quality dial.
 */

import type { Message } from '../types.js';
import type { RunContext, Tool } from './tools.js';

/** Context handed to `instructions()` / `context()` — run context + history. */
export interface AgentContext<D = Record<string, unknown>> extends RunContext<D> {
  /** Conversation history (excluding the current message). */
  history: Message[];
}

export interface AgentDefinition<D = Record<string, unknown>> {
  /** Unique id. Also reported as the producing agent on each turn. */
  id: string;
  /**
   * Model alias (`'fast'` | `'smart'` | a concrete id). Default `'smart'`.
   * Aliases are resolved by the active provider.
   */
  model?: string;
  /** System prompt — a string, or a function of the run context. */
  instructions: string | ((ctx: AgentContext<D>) => string | Promise<string>);
  /**
   * One-line capability description shown to the router so it can select this
   * agent. Defaults to `id`. This is the single routing source of truth.
   */
  describe?: string;
  /** Tools available to this agent. */
  tools?: Tool<D>[];
  /**
   * Lazy context provider. Runs only when this agent is selected; the returned
   * object is merged into `ctx.data` before the loop, and is reachable from
   * `instructions()` and every tool.
   */
  context?: (ctx: AgentContext<D>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Max LLM rounds before the loop stops. Default 10. Prevents runaway loops. */
  maxSteps?: number;
  /** Return true to escalate a `fast` model to `smartModel` for this message. */
  escalate?: (message: string) => boolean;
  /** Model alias to escalate to. Default `'smart'`. */
  smartModel?: string;
  /**
   * Whether the router may select this agent. Default `true`. Set `false` for
   * background agents that run only when invoked explicitly (`run({ agent })`).
   */
  routable?: boolean;
}

/** Define an agent. Identity helper for inference and IDE support. */
export function defineAgent<D = Record<string, unknown>>(
  def: AgentDefinition<D>,
): AgentDefinition<D> {
  return def;
}

/** The router-facing description for an agent. */
export function agentDescription(agent: { id: string; describe?: string }): string {
  return agent.describe ?? agent.id;
}

/**
 * Resolve the model alias for a call, applying fast→smart escalation when the
 * agent's `escalate(message)` matches.
 */
export function resolveAgentModel(agent: AgentDefinition, message: string): string {
  const model = agent.model ?? 'smart';
  if (model === 'fast' && agent.escalate?.(message)) {
    return agent.smartModel ?? 'smart';
  }
  return model;
}
