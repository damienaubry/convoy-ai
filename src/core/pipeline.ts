/**
 * Convoy — the orchestration pipeline.
 *
 * `createConvoy()` wires agents, a provider, memory and hooks into a single
 * `run()`. The lifecycle is a linear, early-return sequence:
 *
 *   load history → route (or forced agent) → authorize → run loop → persist
 *
 * Every non-happy branch (missing capability, direct reply, blocked) still
 * persists a turn so the conversation stays coherent. The orchestrator imports
 * no database and no transport: memory is a `Store`, progress is an `onEvent`
 * callback, access control is a hook. Swap any of them without touching core.
 */

import type { Message, Usage } from '../types.js';
import { zeroUsage } from '../types.js';
import { resolveProvider, type ProviderInput } from '../providers/resolve.js';
import type { PricingTable } from '../providers/cost.js';
import type { Store } from '../memory/base.js';
import { memoryStore } from '../memory/memory.js';
import type { ConvoyEvent } from '../streaming/events.js';
import type { Hooks } from '../hooks/index.js';
import type { AgentContext, AgentDefinition } from './agent.js';
import { runAgent } from './loop.js';
import { createRouter, type Router, type RouterOptions } from './router.js';
import type { RunContext } from './tools.js';

/** Customizable user-facing copy. Defaults are English; override for i18n. */
export interface ConvoyMessages {
  /** Reply when no agent matches. Default: a polite "not yet" message. */
  missingCapability: string;
  /** Reply when authorization denies an agent. */
  blocked: (reason?: string) => string;
  /** Reply when an unknown agent is forced. */
  unknownAgent: (agentId: string) => string;
  /** Reply when the agent loop throws. */
  error: string;
}

const DEFAULT_MESSAGES: ConvoyMessages = {
  missingCapability: "I can't do that yet, but I've noted the request.",
  blocked: (reason) => `That agent isn't available right now.${reason ? ` ${reason}` : ''}`,
  unknownAgent: (id) => `No agent named "${id}" is registered.`,
  error: 'Sorry, something went wrong. Please try again.',
};

export interface ConvoyOptions<D = Record<string, unknown>> {
  agents: AgentDefinition<D>[];
  /**
   * The LLM provider — a `Provider` instance, or a shorthand string
   * (`'openai'` / `'anthropic'`) resolved to its default factory. Use the
   * factory (`anthropicProvider({ … })`) for a custom key, model aliases or an
   * injected client.
   */
  provider: ProviderInput;
  /** Conversation memory. Default: in-process store (dev/testing). */
  memory?: Store;
  /** Custom router. Default: one built from the agents' `describe` fields. */
  router?: Router;
  /** Extra options for the default router (model, fallback, assistantName…). */
  routerOptions?: Partial<Omit<RouterOptions<D>, 'agents' | 'provider'>>;
  hooks?: Hooks<D>;
  /** Pricing table for cost estimation. Default: built-in rates. */
  pricing?: PricingTable;
  /** Override user-facing copy (i18n). */
  messages?: Partial<ConvoyMessages>;
}

export type RunOutcome = 'agent' | 'missing' | 'direct' | 'blocked' | 'error';

export interface RunParams<D = Record<string, unknown>> {
  message: string;
  /** Stable conversation id; keys memory. */
  sessionId: string;
  /** Host-supplied data merged into the run context (userId, db handles…). */
  data?: D;
  /** Force a specific agent, bypassing the router. */
  agent?: string;
  /** Cancellation, propagated to the LLM call and tools. */
  signal?: AbortSignal;
  /** Progress events (text deltas, tool calls, routing, done). */
  onEvent?: (event: ConvoyEvent) => void;
  /**
   * Convenience sugar over `onEvent`: called with each streamed text delta.
   * Use this when all you want is to stream the answer; use `onEvent` for the
   * full typed event stream (tool calls, routing, done…). Both may be set.
   */
  onChunk?: (text: string) => void;
}

export interface ConvoyResult {
  content: string;
  /** Producing agent id, or `'router'` / `'gate'` / `'error'` for non-agent outcomes. */
  agentId: string;
  outcome: RunOutcome;
  toolsUsed: string[];
  steps: number;
  usage: Usage;
  costUsd: number | null;
}

export interface Convoy<D = Record<string, unknown>> {
  run(params: RunParams<D>): Promise<ConvoyResult>;
  readonly router: Router;
  readonly agents: AgentDefinition<D>[];
}

export function createConvoy<D = Record<string, unknown>>(
  options: ConvoyOptions<D>,
): Convoy<D> {
  const provider = resolveProvider(options.provider);
  const memory = options.memory ?? memoryStore();
  const agents = new Map(options.agents.map((a) => [a.id, a]));
  const messages: ConvoyMessages = { ...DEFAULT_MESSAGES, ...options.messages };
  const router =
    options.router ??
    createRouter<D>({ agents: options.agents, provider, ...options.routerOptions });

  async function persist(
    sessionId: string,
    userMessage: string,
    assistant: { content: string; agentId: string },
    extra: Message[] = [],
  ): Promise<void> {
    await memory.append(sessionId, [
      { role: 'user', content: userMessage },
      ...extra,
      { role: 'assistant', content: assistant.content, agentId: assistant.agentId },
    ]);
  }

  async function run(params: RunParams<D>): Promise<ConvoyResult> {
    const { message, sessionId } = params;

    // One event sink: fans out to onEvent (typed) and onChunk (text sugar).
    const onEvent =
      params.onEvent || params.onChunk
        ? (event: ConvoyEvent) => {
            params.onEvent?.(event);
            if (params.onChunk && event.type === 'text') params.onChunk(event.delta);
          }
        : undefined;

    const history = await memory.load(sessionId);
    const ctx: RunContext<D> = {
      sessionId,
      message,
      data: (params.data ?? {}) as D,
      ...(params.signal ? { signal: params.signal } : {}),
    };

    // ── 1. Select the agent: forced, or via the router ──────────────────────
    let agentId: string;
    if (params.agent) {
      if (!agents.has(params.agent)) {
        const content = messages.unknownAgent(params.agent);
        await persist(sessionId, message, { content, agentId: 'error' });
        return done('error', { content, agentId: 'error', toolsUsed: [], steps: 0 }, onEvent);
      }
      agentId = params.agent;
      onEvent?.({ type: 'route', payload: { outcome: 'agent', agentId } });
    } else {
      const route = await router.route(message, history, params.signal ? { signal: params.signal } : {});

      if (route.type === 'missing') {
        onEvent?.({ type: 'route', payload: { outcome: 'missing', intent: route.intent } });
        await options.hooks?.onMissingCapability?.(
          {
            intent: route.intent,
            ...(route.suggestedAgent ? { suggestedAgent: route.suggestedAgent } : {}),
            message,
            sessionId,
          },
          ctx,
        );
        await persist(sessionId, message, { content: messages.missingCapability, agentId: 'router' });
        return done(
          'missing',
          { content: messages.missingCapability, agentId: 'router', toolsUsed: [], steps: 0 },
          onEvent,
        );
      }

      if (route.type === 'direct') {
        onEvent?.({ type: 'route', payload: { outcome: 'direct' } });
        await persist(sessionId, message, { content: route.reply, agentId: 'router' });
        return done('direct', { content: route.reply, agentId: 'router', toolsUsed: [], steps: 0 }, onEvent);
      }

      agentId = route.agentId;
      onEvent?.({ type: 'route', payload: { outcome: 'agent', agentId } });
    }

    // ── 2. Authorization (optional) ─────────────────────────────────────────
    if (options.hooks?.authorize) {
      const verdict = await options.hooks.authorize(agentId, ctx);
      if (!verdict.allowed) {
        const content = messages.blocked(verdict.reason);
        await persist(sessionId, message, { content, agentId: 'gate' });
        return done('blocked', { content, agentId: 'gate', toolsUsed: [], steps: 0 }, onEvent);
      }
    }

    // ── 3. Run the agent loop ───────────────────────────────────────────────
    const agent = agents.get(agentId)!;
    const agentCtx: AgentContext<D> = { ...ctx, history };

    try {
      const result = await runAgent<D>({
        agent,
        provider,
        ctx: agentCtx,
        ...(options.pricing ? { pricing: options.pricing } : {}),
        ...(onEvent ? { onEvent } : {}),
      });

      await persist(sessionId, message, { content: result.content, agentId: result.agentId });
      await options.hooks?.onUsage?.(result.usage, result.costUsd, {
        agentId: result.agentId,
        model: result.model,
        sessionId,
      });

      onEvent?.({
        type: 'done',
        content: result.content,
        agentId: result.agentId,
        usage: result.usage,
        costUsd: result.costUsd,
      });

      return {
        content: result.content,
        agentId: result.agentId,
        outcome: 'agent',
        toolsUsed: result.toolsUsed,
        steps: result.steps,
        usage: result.usage,
        costUsd: result.costUsd,
      };
    } catch (err) {
      const code = (err as Error)?.name === 'AbortError' ? 'aborted' : 'runtime';
      onEvent?.({ type: 'error', message: (err as Error)?.message ?? 'error', code });
      return {
        content: messages.error,
        agentId: 'error',
        outcome: 'error',
        toolsUsed: [],
        steps: 0,
        usage: zeroUsage(),
        costUsd: null,
      };
    }
  }

  return { run, router, agents: options.agents };
}

function done(
  outcome: RunOutcome,
  partial: { content: string; agentId: string; toolsUsed: string[]; steps: number },
  onEvent?: (event: ConvoyEvent) => void,
): ConvoyResult {
  // Non-agent outcomes (direct reply, missing capability, blocked, unknown
  // agent) still produce assistant content. Emit it as a text event so a
  // streaming-only consumer (onChunk) receives it, just like an agent answer.
  if (partial.content) onEvent?.({ type: 'text', delta: partial.content });
  onEvent?.({
    type: 'done',
    content: partial.content,
    agentId: partial.agentId,
    usage: zeroUsage(),
    costUsd: null,
  });
  return {
    content: partial.content,
    agentId: partial.agentId,
    outcome,
    toolsUsed: partial.toolsUsed,
    steps: partial.steps,
    usage: zeroUsage(),
    costUsd: null,
  };
}
