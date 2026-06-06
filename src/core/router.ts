/**
 * Convoy — LLM router.
 *
 * A single cheap LLM call classifies each message into exactly one of three
 * outcomes — route to an agent, log a missing capability, or reply directly.
 * That trichotomy unifies dispatch, graceful degradation, and product telemetry
 * (the "what do users want that I can't do yet?" signal) in one place.
 *
 * Two deliberate improvements over a typical hand-rolled router:
 *  - the agent catalog is DERIVED from each agent's `describe` — there is no
 *    second, hand-synced list to drift out of date;
 *  - the decision is read from a forced tool call (structured output), not by
 *    string-stripping JSON out of free-form text.
 */

import type { JSONSchema, Message } from '../types.js';
import type { Provider } from '../providers/base.js';
import { agentDescription, type AgentDefinition } from './agent.js';

export type RouteResult =
  | { type: 'agent'; agentId: string }
  | { type: 'missing'; intent: string; suggestedAgent?: string }
  | { type: 'direct'; reply: string };

export interface RouterOptions<D = Record<string, unknown>> {
  agents: AgentDefinition<D>[];
  provider: Provider;
  /** Model alias for the routing call. Default `'fast'`. */
  model?: string;
  /** Extra guidance appended to the router system prompt. */
  instructions?: string;
  /** Assistant persona name used in direct replies. Default `'the assistant'`. */
  assistantName?: string;
  /** Deterministic safety net used when the LLM call fails or is unusable. */
  fallback?: (message: string) => RouteResult | null;
  /** Max messages of history to include as routing context. Default 4. */
  historyWindow?: number;
}

export interface Router {
  route(message: string, history?: Message[], opts?: { signal?: AbortSignal }): Promise<RouteResult>;
  readonly agentIds: string[];
}

const ROUTE_TOOL = 'select_route';

export function createRouter<D>(options: RouterOptions<D>): Router {
  const routable = options.agents.filter((a) => a.routable !== false);
  const agentIds = routable.map((a) => a.id);
  const model = options.model ?? 'fast';
  const assistantName = options.assistantName ?? 'the assistant';
  const historyWindow = options.historyWindow ?? 4;

  const system = buildSystemPrompt(routable, assistantName, options.instructions);
  const tool = buildRouteTool(agentIds);

  return {
    agentIds,

    async route(message, history = [], opts = {}) {
      try {
        const context = buildHistoryContext(history, historyWindow);
        const result = await options.provider.complete({
          model: options.provider.resolveModel(model),
          system,
          messages: [{ role: 'user', content: context ? `${message}\n\n${context}` : message }],
          tools: [tool],
          toolChoice: { name: ROUTE_TOOL },
          maxTokens: 300,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });

        const decision = readDecision(result.toolCalls[0]?.args, result.content);
        const routed = interpret(decision, agentIds);
        if (routed) return routed;

        // The call succeeded but produced no usable decision — surface it so a
        // misconfigured prompt/model is visible rather than silently "missing".
        console.warn(
          '[convoy:router] no usable routing decision, using fallback. Raw:',
          JSON.stringify(result.toolCalls[0]?.args ?? result.content).slice(0, 300),
        );
        return options.fallback?.(message) ?? unmatched();
      } catch (err) {
        // A routing call should never fail silently — a bad key/model/quota here
        // makes every message look "unclassified". Log the real cause.
        console.warn('[convoy:router] routing call failed, using fallback:', (err as Error)?.message ?? err);
        return options.fallback?.(message) ?? unmatched();
      }
    },
  };
}

// ── Prompt + tool construction ───────────────────────────────────────────────

function buildSystemPrompt(
  agents: ReadonlyArray<{ id: string; describe?: string }>,
  assistantName: string,
  extra?: string,
): string {
  const catalog = agents.length
    ? agents.map((a) => `- ${a.id}: ${agentDescription(a)}`).join('\n')
    : '(no specialized agents available)';

  return [
    `You are an intent router for a multi-agent assistant. Read the user's message`,
    `and decide who should handle it by calling the ${ROUTE_TOOL} tool exactly once.`,
    ``,
    `Available agents:`,
    catalog,
    ``,
    `Rules:`,
    `1. If the message clearly matches an agent, set agentId to that agent's id.`,
    `2. If it is a greeting, small talk, or a general question needing no agent,`,
    `   set directReply to a short, friendly answer (you are "${assistantName}").`,
    `3. If it requests something no available agent can do, set missingCapability`,
    `   to a short description of the unmet need (and suggestedAgent if obvious).`,
    `4. When a recent message shows an ongoing conversation with an agent and this`,
    `   is a follow-up, keep routing to that same agent.`,
    `5. Set only the field that applies; leave the others empty.`,
    extra ? `\n${extra}` : '',
  ].join('\n');
}

function buildRouteTool(agentIds: string[]): { name: string; description: string; parameters: JSONSchema } {
  return {
    name: ROUTE_TOOL,
    description: 'Record the routing decision for the user message.',
    parameters: {
      type: 'object',
      properties: {
        agentId: {
          type: 'string',
          description: 'Id of the agent to handle the message, or empty.',
          enum: ['', ...agentIds],
        },
        missingCapability: {
          type: 'string',
          description: 'Short description of an unmet need no agent covers, or empty.',
        },
        suggestedAgent: {
          type: 'string',
          description: 'Optional name for a hypothetical agent that would fit.',
        },
        directReply: {
          type: 'string',
          description: 'A short reply for greetings/chit-chat needing no agent, or empty.',
        },
      },
    },
  };
}

// ── Decision parsing ─────────────────────────────────────────────────────────

interface RouterDecision {
  agentId?: string;
  missingCapability?: string;
  suggestedAgent?: string;
  directReply?: string;
}

function readDecision(args: Record<string, unknown> | undefined, content: string): RouterDecision {
  if (args && Object.keys(args).length) return args as RouterDecision;
  // Fallback: some models emit JSON in content despite forced tools.
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned) as RouterDecision;
  } catch {
    return {};
  }
}

function interpret(d: RouterDecision, agentIds: string[]): RouteResult | null {
  const agentId = typeof d.agentId === 'string' ? d.agentId.trim() : '';
  if (agentId && agentIds.includes(agentId)) return { type: 'agent', agentId };

  const intent = typeof d.missingCapability === 'string' ? d.missingCapability.trim() : '';
  if (intent) {
    const suggested = typeof d.suggestedAgent === 'string' ? d.suggestedAgent.trim() : '';
    return suggested
      ? { type: 'missing', intent, suggestedAgent: suggested }
      : { type: 'missing', intent };
  }

  const reply = typeof d.directReply === 'string' ? d.directReply.trim() : '';
  if (reply) return { type: 'direct', reply };

  return null;
}

function buildHistoryContext(history: Message[], window: number): string {
  const recent = history.slice(-window).filter((m) => m.role === 'user' || m.role === 'assistant');
  if (!recent.length) return '';
  const lines = recent.map((m) => {
    const who = m.role === 'assistant' ? `assistant${m.agentId ? `(${m.agentId})` : ''}` : 'user';
    const text = (m.content ?? '').slice(0, 200);
    return `[${who}]: ${text}`;
  });
  return `Recent context:\n${lines.join('\n')}`;
}

function unmatched(): RouteResult {
  return { type: 'missing', intent: 'unclassified message' };
}
