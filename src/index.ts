/**
 * Convoy — a lightweight framework for building multi-agent LLM systems.
 *
 * Public API. The whole surface fits on one page:
 *
 *   createConvoy   — wire agents + provider + memory into a `run()`
 *   defineAgent    — instructions + tools + model tier + router description
 *   defineTool     — name + description + parameters + execute
 *   createRouter   — LLM intent routing (built in automatically)
 *   openaiProvider / anthropicProvider — LLM providers
 *   memoryStore / redisStore / tieredStore — conversation memory
 *   defineAdapter  — plug-and-play external integrations
 */

// ── Pipeline ─────────────────────────────────────────────────────────────────
export { createConvoy } from './core/pipeline.js';
export type {
  Convoy,
  ConvoyOptions,
  ConvoyMessages,
  RunParams,
  RunOutcome,
  ConvoyResult,
} from './core/pipeline.js';

// ── Agents & tools ───────────────────────────────────────────────────────────
export { defineAgent, agentDescription, resolveAgentModel } from './core/agent.js';
export type { AgentDefinition, AgentContext } from './core/agent.js';
export { defineTool, toToolSchema, encodeToolResult } from './core/tools.js';
export type { Tool, RunContext } from './core/tools.js';

// ── Router ───────────────────────────────────────────────────────────────────
export { createRouter } from './core/router.js';
export type { Router, RouterOptions, RouteResult } from './core/router.js';

// ── Agent loop (advanced: run an agent without the pipeline) ──────────────────
export { runAgent } from './core/loop.js';
export type { AgentResult, RunAgentParams } from './core/loop.js';

// ── Providers ────────────────────────────────────────────────────────────────
export { openaiProvider } from './providers/openai.js';
export type { OpenAIProviderOptions } from './providers/openai.js';
export { anthropicProvider } from './providers/anthropic.js';
export type { AnthropicProviderOptions } from './providers/anthropic.js';
export { withRetry, safeParse } from './providers/base.js';
export type { Provider, ModelAliases } from './providers/base.js';
export { resolveProvider } from './providers/resolve.js';
export type { ProviderInput } from './providers/resolve.js';
export { estimateCost, DEFAULT_PRICING } from './providers/cost.js';
export type { PricingTable, ModelPrice } from './providers/cost.js';

// ── Memory ───────────────────────────────────────────────────────────────────
export { memoryStore } from './memory/memory.js';
export type { MemoryStoreOptions } from './memory/memory.js';
export { redisStore } from './memory/redis.js';
export type { RedisStoreOptions, RedisLike } from './memory/redis.js';
export { tieredStore } from './memory/tiered.js';
export type { TieredOptions } from './memory/tiered.js';
export type { Store } from './memory/base.js';

// ── Adapters ─────────────────────────────────────────────────────────────────
export {
  defineAdapter,
  resolveAdapter,
  resolveAllAdapters,
  listActiveLabels,
} from './adapters/base.js';
export type { Adapter, AdapterBase } from './adapters/base.js';

// ── Hooks ────────────────────────────────────────────────────────────────────
export type {
  Hooks,
  AuthorizeResult,
  MissingCapabilityInfo,
  UsageInfo,
} from './hooks/index.js';

// ── Streaming events ─────────────────────────────────────────────────────────
export { truncateResult } from './streaming/events.js';
export type { ConvoyEvent, EventSink, RouteEventPayload } from './streaming/events.js';

// ── Core types ───────────────────────────────────────────────────────────────
export { addUsage, zeroUsage } from './types.js';
export type {
  Message,
  Role,
  ToolCall,
  ToolSchema,
  Usage,
  JSONSchema,
  CompletionRequest,
  CompletionResult,
  ProviderStreamEvent,
  ToolChoice,
} from './types.js';
