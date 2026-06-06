/**
 * Convoy — basic example.
 *
 * Two agents, in-memory sessions, one provider. A complete multi-agent system
 * in ~40 lines.
 *
 *   ANTHROPIC_API_KEY=sk-... npm run example:basic   # or OPENAI_API_KEY
 *
 * In your own project the import is just:  import { createConvoy, defineAgent } from 'convoy-ai'
 */

import { createConvoy, defineAgent, defineTool } from '../../src/index.js';

// Use whichever key is set: Anthropic if present, otherwise OpenAI.
const provider = process.env.ANTHROPIC_API_KEY
  ? 'anthropic'
  : process.env.OPENAI_API_KEY
    ? 'openai'
    : null;

if (!provider) {
  console.error('Set ANTHROPIC_API_KEY or OPENAI_API_KEY to run this example.');
  process.exit(1);
}

const ORDERS: Record<string, { status: string; eta: string }> = {
  o123: { status: 'shipped', eta: 'tomorrow' },
};

const support = defineAgent({
  id: 'support',
  model: 'smart',
  describe: 'Order status, shipping and returns',
  instructions: 'You are a friendly customer-support agent. Keep replies short.',
  tools: [
    defineTool({
      name: 'lookup_order',
      description: 'Look up an order by its id',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: ({ id }: { id: string }) => ORDERS[id] ?? { error: 'order not found' },
    }),
  ],
});

const billing = defineAgent({
  id: 'billing',
  model: 'fast',
  describe: 'Invoices, payments, refunds and subscription plans',
  instructions: 'You handle billing questions. Be precise about amounts and dates.',
});

const convoy = createConvoy({ agents: [support, billing], provider });

const sessionId = 'demo-user';
for (const message of ['Where is my order o123?', 'And can I get a refund on it?']) {
  process.stdout.write(`\n\x1b[1m> ${message}\x1b[0m\n`);
  const res = await convoy.run({
    message,
    sessionId,
    onChunk: (text) => process.stdout.write(text),
  });
  const cost = res.costUsd != null ? `$${res.costUsd.toFixed(6)}` : 'n/a';
  const tools = res.toolsUsed.length ? `tools=[${res.toolsUsed.join(', ')}] ` : '';
  process.stdout.write(`\n\x1b[2m[${res.agentId}] ${tools}cost=${cost}\x1b[0m\n`);
}
