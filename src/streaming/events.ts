/**
 * Convoy — transport-agnostic event stream.
 *
 * `convoy.run()` reports progress by emitting these events to an optional
 * `onEvent` callback. They are plain data, decoupled from any transport — wire
 * them to Socket.io, SSE, a WebSocket, or stdout. The framework never imports a
 * transport; that is the host's choice (see examples/full).
 */

import type { ToolCall, Usage } from '../types.js';

/** The agent the router selected (or a non-agent outcome). */
export interface RouteEventPayload {
  outcome: 'agent' | 'missing' | 'direct';
  agentId?: string;
  /** For `missing`: the unhandled intent the router detected. */
  intent?: string;
}

/** One unit of progress from a `convoy.run()` call. */
export type ConvoyEvent =
  /** Routing decision made. */
  | { type: 'route'; payload: RouteEventPayload }
  /** A new step (LLM round) of the agent loop began. */
  | { type: 'step'; index: number }
  /** A streamed text delta from the model. */
  | { type: 'text'; delta: string }
  /** The model requested a tool. */
  | { type: 'tool_call'; name: string; args: Record<string, unknown> }
  /** A tool finished; `result` is truncated for transport safety. */
  | { type: 'tool_result'; name: string; result: string; isError: boolean }
  /** The run finished successfully. */
  | { type: 'done'; content: string; agentId: string; usage: Usage; costUsd: number | null }
  /** The run failed. */
  | { type: 'error'; message: string; code: string };

/** A consumer of run events. */
export type EventSink = (event: ConvoyEvent) => void;

/** Truncates a tool result for safe transport over a socket. */
export function truncateResult(value: string, max = 500): string {
  return value.length > max ? value.slice(0, max) + '…' : value;
}

/** Re-export for convenience when narrowing tool calls in handlers. */
export type { ToolCall };
