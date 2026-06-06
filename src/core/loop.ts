/**
 * Convoy — the agent loop.
 *
 * THE owned core. One implementation of reason → call tools → feed results →
 * iterate, shared by every agent. Hand-rolled systems copy this loop into each
 * agent file, where they drift (some cap iterations, some don't; some run tools
 * in parallel, some serially; some handle tool errors, some 500). Convoy owns
 * it once, with: a hard `maxSteps` cap, parallel tool execution, structured
 * error recovery, real token→cost accounting, and end-to-end abort.
 */

import type { CompletionResult, Message, Usage } from '../types.js';
import { addUsage, zeroUsage } from '../types.js';
import type { Provider } from '../providers/base.js';
import { estimateCost, type PricingTable } from '../providers/cost.js';
import type { ConvoyEvent } from '../streaming/events.js';
import { truncateResult } from '../streaming/events.js';
import type { AgentContext, AgentDefinition } from './agent.js';
import { resolveAgentModel } from './agent.js';
import { encodeToolResult, toToolSchema, type Tool } from './tools.js';

export interface AgentResult {
  content: string;
  agentId: string;
  /** Number of LLM rounds executed. */
  steps: number;
  /** Whether the loop stopped because it hit `maxSteps`. */
  hitStepLimit: boolean;
  usage: Usage;
  costUsd: number | null;
  /** Concrete model used (after alias resolution + escalation). */
  model: string;
  /** Tool names invoked, in order. */
  toolsUsed: string[];
  /** Assistant + tool messages produced this run (for persistence). */
  newMessages: Message[];
}

export interface RunAgentParams<D> {
  agent: AgentDefinition<D>;
  provider: Provider;
  ctx: AgentContext<D>;
  pricing?: PricingTable;
  onEvent?: (event: ConvoyEvent) => void;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function runAgent<D>(params: RunAgentParams<D>): Promise<AgentResult> {
  const { agent, provider, ctx, pricing, onEvent } = params;
  const maxSteps = agent.maxSteps ?? 10;

  throwIfAborted(ctx.signal);

  // Lazy, declarative context — runs only for the selected agent.
  if (agent.context) {
    const extra = await agent.context(ctx);
    ctx.data = { ...ctx.data, ...extra } as D;
  }

  const system =
    typeof agent.instructions === 'function'
      ? await agent.instructions(ctx)
      : agent.instructions;

  const model = provider.resolveModel(resolveAgentModel(agent as AgentDefinition, ctx.message));

  const tools = (agent.tools ?? []) as Tool<D>[];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const toolSchemas = tools.length ? tools.map((t) => toToolSchema(t as Tool<never, never>)) : undefined;

  const messages: Message[] = [...ctx.history, { role: 'user', content: ctx.message }];
  const newMessages: Message[] = [];
  const toolsUsed: string[] = [];
  let usage = zeroUsage();
  let content = '';
  let rounds = 0;
  let finished = false;

  for (let step = 0; step < maxSteps; step++) {
    throwIfAborted(ctx.signal);
    onEvent?.({ type: 'step', index: step });
    rounds++;

    const result = await consumeStream(provider, {
      model,
      messages,
      ...(system ? { system } : {}),
      ...(toolSchemas ? { tools: toolSchemas, toolChoice: 'auto' as const } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, onEvent);

    usage = addUsage(usage, result.usage);
    content = result.content;

    if (result.toolCalls.length === 0) {
      finished = true;
      break;
    }

    const assistantMsg: Message = {
      role: 'assistant',
      content: result.content || null,
      toolCalls: result.toolCalls,
    };
    messages.push(assistantMsg);
    newMessages.push(assistantMsg);

    const executed = await Promise.all(
      result.toolCalls.map(async (tc) => {
        toolsUsed.push(tc.name);
        const tool = toolMap.get(tc.name);
        let out: string;
        let isError = false;
        if (!tool) {
          out = JSON.stringify({ error: `Unknown tool: ${tc.name}` });
          isError = true;
        } else {
          try {
            out = encodeToolResult(await tool.execute(tc.args as any, ctx));
          } catch (err) {
            out = JSON.stringify({ error: (err as Error)?.message ?? 'Tool execution failed' });
            isError = true;
          }
        }
        onEvent?.({ type: 'tool_result', name: tc.name, result: truncateResult(out), isError });
        return { id: tc.id, name: tc.name, out };
      }),
    );

    for (const e of executed) {
      const toolMsg: Message = { role: 'tool', content: e.out, toolCallId: e.id, name: e.name };
      messages.push(toolMsg);
      newMessages.push(toolMsg);
    }
  }

  const hitStepLimit = !finished;
  const costUsd = estimateCost(model, usage, pricing);

  return {
    content,
    agentId: agent.id,
    steps: rounds,
    hitStepLimit,
    usage,
    costUsd,
    model,
    toolsUsed,
    newMessages,
  };
}

async function consumeStream(
  provider: Provider,
  req: Parameters<Provider['stream']>[0],
  onEvent?: (event: ConvoyEvent) => void,
): Promise<CompletionResult> {
  let result: CompletionResult | undefined;
  for await (const ev of provider.stream(req)) {
    if (ev.type === 'text') {
      if (ev.delta) onEvent?.({ type: 'text', delta: ev.delta });
    } else if (ev.type === 'tool_call') {
      onEvent?.({ type: 'tool_call', name: ev.toolCall.name, args: ev.toolCall.args });
    } else {
      result = ev.result;
    }
  }
  if (!result) throw new Error('[convoy] provider stream ended without a result');
  return result;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}
