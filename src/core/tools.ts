/**
 * Convoy — tools.
 *
 * A tool is `{ name, description, parameters, execute }` — one canonical shape,
 * not the two competing conventions a hand-rolled system tends to grow. The
 * executor receives parsed args plus the run context; its return value is
 * JSON-encoded for the model automatically (strings pass through).
 */

import type { JSONSchema, ToolSchema } from '../types.js';

/** The context every tool executor receives. `D` carries host-supplied data. */
export interface RunContext<D = Record<string, unknown>> {
  /** Stable conversation/session id. */
  sessionId: string;
  /** The current user message being handled. */
  message: string;
  /** Host-supplied data (userId, db handles, resolved adapters, …). */
  data: D;
  /** Propagated cancellation. Tools doing IO should honor it. */
  signal?: AbortSignal;
}

export interface Tool<D = Record<string, unknown>, A = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: JSONSchema;
  /**
   * Run the tool. Return any JSON-serializable value (or a string). Throwing is
   * caught by the loop and surfaced to the model as an error result, so the
   * agent can recover rather than crash the turn.
   */
  execute(args: A, ctx: RunContext<D>): Promise<unknown> | unknown;
}

/** Define a tool. Identity helper that preserves inference on `execute`. */
export function defineTool<D = Record<string, unknown>, A = Record<string, unknown>>(
  tool: Tool<D, A>,
): Tool<D, A> {
  return tool;
}

/** Strip a tool down to the schema sent to the provider. */
export function toToolSchema(tool: Tool<never, never>): ToolSchema {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

/** Normalize a tool's return value into the string the model will read. */
export function encodeToolResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
