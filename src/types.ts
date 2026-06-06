/**
 * Convoy — canonical types.
 *
 * Everything in Convoy speaks ONE provider-neutral message shape. Providers
 * translate to/from their wire format internally, so agents, memory and the
 * pipeline never touch OpenAI- or Anthropic-specific structures. This is the
 * single source of truth a multi-agent system needs — and the thing most
 * hand-rolled systems get wrong by leaking two competing message schemas.
 */

/** A JSON-Schema fragment describing a tool's input. Intentionally loose. */
export type JSONSchema = {
  type?: string;
  properties?: Record<string, JSONSchema>;
  items?: JSONSchema;
  required?: string[];
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
};

/** Roles in a conversation, provider-neutral. */
export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** A normalized tool call requested by the model. */
export interface ToolCall {
  /** Provider-assigned id, used to correlate the matching tool result. */
  id: string;
  /** Tool name the model wants to invoke. */
  name: string;
  /** Parsed arguments (already JSON-decoded). */
  args: Record<string, unknown>;
}

/**
 * A single conversation message. The canonical shape stored in memory and
 * exchanged with providers.
 */
export interface Message {
  role: Role;
  /** Text content. `null` for an assistant turn that is only tool calls. */
  content: string | null;
  /** Present on `assistant` messages that requested tools. */
  toolCalls?: ToolCall[];
  /** Present on `tool` messages — the id of the call this answers. */
  toolCallId?: string;
  /** Optional: the tool's name (on `tool` messages) for readability. */
  name?: string;
  /** Optional metadata: which agent produced this turn. Stored in memory. */
  agentId?: string;
}

/** Token accounting returned by every provider call. */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Sums two usage objects. */
export function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** An empty usage accumulator. */
export function zeroUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/** How the model should treat tools on a given call. */
export type ToolChoice = 'auto' | 'required' | { name: string };

/** A normalized request sent to a provider. */
export interface CompletionRequest {
  /** Concrete model id (already resolved from any alias). */
  model: string;
  /** Conversation messages (excluding the system prompt). */
  messages: Message[];
  /** System prompt, kept separate so each provider places it correctly. */
  system?: string;
  /** Tool schemas the model may call. */
  tools?: ToolSchema[];
  toolChoice?: ToolChoice;
  maxTokens?: number;
  /** Cancels the underlying SDK request when aborted. */
  signal?: AbortSignal;
}

/** The result of a (possibly streamed) completion. */
export interface CompletionResult {
  content: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** The concrete model that produced this result. */
  model: string;
}

/** Events yielded while streaming a single provider call. */
export type ProviderStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; toolCall: ToolCall }
  | { type: 'done'; result: CompletionResult };

/** A tool's schema, without its executor. Safe to send to a provider. */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: JSONSchema;
}
