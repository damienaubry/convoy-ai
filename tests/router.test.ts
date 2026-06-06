import { describe, it, expect } from 'vitest';
import { createRouter } from '../src/core/router.js';
import { defineAgent } from '../src/core/agent.js';
import { scriptedProvider, routeDecision } from './helpers.js';

const support = defineAgent({ id: 'support', instructions: 'support', describe: 'Order and account help' });
const billing = defineAgent({ id: 'billing', instructions: 'billing', describe: 'Invoices and payments' });
const background = defineAgent({ id: 'cron', instructions: 'bg', routable: false });

describe('createRouter', () => {
  it('routes to an agent when the decision names a valid id', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ agentId: 'billing' })] }]);
    const router = createRouter({ agents: [support, billing], provider });
    const result = await router.route('where is my invoice?');
    expect(result).toEqual({ type: 'agent', agentId: 'billing' });
  });

  it('uses the fast tier and a forced tool choice for the routing call', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ agentId: 'support' })] }]);
    const router = createRouter({ agents: [support, billing], provider });
    await router.route('hi');
    expect(provider.calls[0]!.model).toBe('mock-fast');
    expect(provider.calls[0]!.toolChoice).toEqual({ name: 'select_route' });
  });

  it('returns a missing capability with suggested agent', async () => {
    const provider = scriptedProvider([
      { toolCalls: [routeDecision({ missingCapability: 'schedule a meeting', suggestedAgent: 'calendar' })] },
    ]);
    const router = createRouter({ agents: [support, billing], provider });
    const result = await router.route('book a meeting tomorrow');
    expect(result).toEqual({ type: 'missing', intent: 'schedule a meeting', suggestedAgent: 'calendar' });
  });

  it('returns a direct reply for chit-chat', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ directReply: 'Hello there!' })] }]);
    const router = createRouter({ agents: [support, billing], provider });
    const result = await router.route('hey');
    expect(result).toEqual({ type: 'direct', reply: 'Hello there!' });
  });

  it('ignores an unknown agent id and falls back', async () => {
    const provider = scriptedProvider([{ toolCalls: [routeDecision({ agentId: 'nonexistent' })] }]);
    const router = createRouter({
      agents: [support, billing],
      provider,
      fallback: () => ({ type: 'agent', agentId: 'support' }),
    });
    const result = await router.route('???');
    expect(result).toEqual({ type: 'agent', agentId: 'support' });
  });

  it('excludes non-routable agents from the catalog', () => {
    const provider = scriptedProvider([{}]);
    const router = createRouter({ agents: [support, billing, background], provider });
    expect(router.agentIds).toEqual(['support', 'billing']);
  });

  it('falls back to the regex net when the provider throws', async () => {
    const provider = scriptedProvider([{}]);
    provider.complete = async () => {
      throw new Error('LLM down');
    };
    const router = createRouter({
      agents: [support, billing],
      provider,
      fallback: (msg) => (msg.includes('pay') ? { type: 'agent', agentId: 'billing' } : null),
    });
    expect(await router.route('I want to pay')).toEqual({ type: 'agent', agentId: 'billing' });
    expect(await router.route('random')).toEqual({ type: 'missing', intent: 'unclassified message' });
  });

  it('reads a decision from JSON content when no tool call is returned', async () => {
    const provider = scriptedProvider([{ content: '```json\n{"agentId":"support"}\n```' }]);
    const router = createRouter({ agents: [support, billing], provider });
    const result = await router.route('help me');
    expect(result).toEqual({ type: 'agent', agentId: 'support' });
  });
});
