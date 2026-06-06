#!/usr/bin/env node
/**
 * Pre-publish smoke test.
 *
 * Builds + packs Convoy, installs the resulting tarball into a throwaway
 * project, and verifies the PUBLISHED artifact as a real consumer would:
 *   1. type-check — `import { … } from 'convoy-ai'` resolves with correct types;
 *   2. runtime    — a full multi-agent turn runs end-to-end (mock provider, no
 *                   API key) through the packaged dist.
 *
 * Run it before every release (and in CI):  npm run smoke:publish
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'pipe' }).toString();
const step = (msg) => process.stdout.write(`· ${msg}\n`);

let tmp;
let tarball;
try {
  step('building convoy');
  run('npm run build', root);

  step('packing tarball');
  for (const f of readdirSync(root)) if (f.endsWith('.tgz')) rmSync(join(root, f));
  const packed = run('npm pack', root).trim().split('\n').pop().trim();
  tarball = join(root, packed);

  tmp = mkdtempSync(join(tmpdir(), 'convoy-smoke-'));
  step(`fresh consumer project: ${tmp}`);

  writeFileSync(
    join(tmp, 'package.json'),
    JSON.stringify(
      {
        name: 'convoy-smoke',
        private: true,
        type: 'module',
        dependencies: { 'convoy-ai': `file:${tarball}` },
        devDependencies: { typescript: '^5.7.0' },
      },
      null,
      2,
    ),
  );

  // Type-only consumer — fails if exports/types are broken.
  writeFileSync(
    join(tmp, 'check.ts'),
    `import { createConvoy, defineAgent, defineTool, type Provider, type ConvoyResult } from 'convoy-ai';
const agent = defineAgent({ id: 'a', describe: 'a', instructions: 'x', tools: [
  defineTool({ name: 't', description: '', parameters: { type: 'object', properties: {} }, execute: () => 1 }),
] });
export const provider: Provider | null = null;
export const result: Promise<ConvoyResult> | null =
  provider ? createConvoy({ agents: [agent], provider }).run({ message: 'hi', sessionId: 's' }) : null;
`,
  );
  writeFileSync(
    join(tmp, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2022',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['check.ts'],
      },
      null,
      2,
    ),
  );

  // Runtime consumer — a full turn through the packaged dist, mock provider.
  writeFileSync(
    join(tmp, 'app.mjs'),
    `import { createConvoy, defineAgent, defineTool } from 'convoy-ai';
const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
let streamCalls = 0;
const provider = {
  name: 'mock',
  resolveModel: (a) => a,
  async complete(req) {
    return { content: '', toolCalls: [{ id: 'r', name: 'select_route', args: { agentId: 'support' } }], usage, model: req.model };
  },
  async *stream(req) {
    streamCalls++;
    if (streamCalls === 1) {
      const tc = { id: 't1', name: 'lookup_order', args: { id: 'o123' } };
      yield { type: 'tool_call', toolCall: tc };
      yield { type: 'done', result: { content: '', toolCalls: [tc], usage, model: req.model } };
    } else {
      const text = 'Order o123 is shipped.';
      yield { type: 'text', delta: text };
      yield { type: 'done', result: { content: text, toolCalls: [], usage, model: req.model } };
    }
  },
};
const support = defineAgent({ id: 'support', describe: 'orders', instructions: 'x', tools: [
  defineTool({ name: 'lookup_order', description: 'look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, execute: ({ id }) => ({ id, status: 'shipped' }) }),
] });
const convoy = createConvoy({ agents: [support], provider, pricing: { smart: { input: 1, output: 1 } } });
let streamed = '';
const res = await convoy.run({ message: 'where is o123?', sessionId: 's', onChunk: (t) => { streamed += t; } });
const ok = res.agentId === 'support' && res.toolsUsed.includes('lookup_order') && res.content.includes('shipped') && streamed.includes('shipped') && res.steps === 2;
if (!ok) { console.error('runtime turn did not behave as expected', res); process.exit(1); }
console.log('runtime turn OK');
`,
  );

  step('installing tarball into the consumer');
  run('npm install --no-audit --no-fund', tmp);

  step('type-checking the published types');
  run('npx tsc -p tsconfig.json', tmp);

  step('running a full turn through the packaged dist');
  process.stdout.write('  ' + run('node app.mjs', tmp).trim() + '\n');

  console.log('\n✅ SMOKE PASSED — the packaged tarball installs, type-checks and runs.');
} catch (err) {
  console.error('\n❌ SMOKE FAILED\n');
  if (err.stdout) console.error(err.stdout.toString());
  if (err.stderr) console.error(err.stderr.toString());
  else console.error(err?.message ?? err);
  process.exitCode = 1;
} finally {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (tarball) rmSync(tarball, { force: true });
}
