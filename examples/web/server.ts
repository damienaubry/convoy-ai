/**
 * Convoy web example — a browser chat app on Node's built-in HTTP server.
 *
 * No framework, no CDN, no build step: one file serves a self-contained HTML
 * page and streams answers token-by-token over Server-Sent Events. It's the
 * "I'm shipping a product chat" shape — distinct from the terminal CLI
 * (examples/basic) and the Express server (examples/full).
 *
 * What it shows:
 *   - two routable agents (support with an order-lookup tool, billing);
 *   - the router answering chit-chat itself via a direct reply (no agent);
 *   - in-process session memory keyed by a sessionId the browser keeps, so
 *     follow-up questions ("and refund it?") keep their context;
 *   - live streaming: convoy `onChunk` → SSE → a ReadableStream reader in the
 *     page that appends tokens to the assistant bubble as they arrive.
 *
 *   ANTHROPIC_API_KEY=sk-ant-... npx tsx examples/web/server.ts
 *   # or
 *   OPENAI_API_KEY=sk-...        npx tsx examples/web/server.ts
 *
 * Then open http://localhost:3000 in a browser.
 */

import { createServer } from 'node:http';
import { createConvoy, defineAgent, defineTool, memoryStore } from '../../src/index.js';

// ── Guard: pick a provider from whichever key is present ─────────────────────
const provider: 'anthropic' | 'openai' = process.env.ANTHROPIC_API_KEY
  ? 'anthropic'
  : 'openai';

if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
  console.error('Set ANTHROPIC_API_KEY or OPENAI_API_KEY to run this example.');
  process.exit(1);
}

// ── A toy order book the support agent can look into ─────────────────────────
const ORDERS: Record<string, { status: string; eta: string; total: string }> = {
  o123: { status: 'shipped', eta: 'tomorrow', total: '$48.00' },
  o456: { status: 'processing', eta: 'in 3 days', total: '$12.50' },
};

// ── Agents ───────────────────────────────────────────────────────────────────
const support = defineAgent({
  id: 'support',
  model: 'smart',
  describe: 'Order status, shipping, delivery estimates and returns',
  instructions:
    'You are a friendly customer-support agent. Look orders up by id before ' +
    'answering about them. Keep replies short and warm.',
  tools: [
    defineTool<Record<string, unknown>, { id: string }>({
      name: 'lookup_order',
      description: 'Look up an order by its id (e.g. o123)',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The order id' } },
        required: ['id'],
      },
      // noUncheckedIndexedAccess → the index access is T | undefined; guard it.
      execute: ({ id }) => ORDERS[id] ?? { error: `no order "${id}" found` },
    }),
  ],
});

const billing = defineAgent({
  id: 'billing',
  model: 'fast',
  describe: 'Invoices, payments, refunds and subscription plans',
  instructions:
    'You handle billing questions. Be precise about amounts and dates. ' +
    'When the customer gives an order id, use issue_refund to process it.',
  tools: [
    defineTool<Record<string, unknown>, { id: string }>({
      name: 'issue_refund',
      description: 'Issue a refund for an order by its id (e.g. o123)',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The order id' } },
        required: ['id'],
      },
      execute: ({ id }) => {
        const order = ORDERS[id];
        if (!order) return { error: `no order "${id}" found` };
        return { refunded: true, id, amount: order.total };
      },
    }),
  ],
});

const convoy = createConvoy({
  agents: [support, billing],
  provider,
  memory: memoryStore(),
});

// ── The page: a single self-contained HTML document (no external assets) ─────
const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Convoy · chat</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: #0f1115; color: #e7e9ee; display: flex; justify-content: center;
  }
  main { width: 100%; max-width: 680px; height: 100dvh; display: flex; flex-direction: column; }
  header { padding: 16px 20px; border-bottom: 1px solid #232733; }
  header h1 { margin: 0; font-size: 16px; }
  header p { margin: 2px 0 0; font-size: 12px; color: #8a90a2; }
  #log { flex: 1; overflow-y: auto; padding: 20px; display: flex; flex-direction: column; gap: 12px; }
  .row { display: flex; }
  .row.user { justify-content: flex-end; }
  .bubble {
    max-width: 80%; padding: 10px 14px; border-radius: 14px;
    word-wrap: break-word; overflow-wrap: anywhere;
  }
  .user .bubble { background: #3b6cf6; color: #fff; border-bottom-right-radius: 4px; }
  .assistant .bubble { background: #1b1f29; border: 1px solid #232733; border-bottom-left-radius: 4px; }
  .bubble .text { white-space: pre-wrap; }
  .bubble .text.md { white-space: normal; }
  .md p { margin: 0 0 8px; }
  .md p:last-child { margin-bottom: 0; }
  .md ul, .md ol { margin: 6px 0; padding-left: 20px; }
  .md li { margin: 2px 0; }
  .md h3, .md h4, .md h5 { margin: 10px 0 6px; font-size: 14px; line-height: 1.3; }
  .md strong { font-weight: 700; }
  .md em { font-style: italic; }
  .meta {
    margin-top: 8px; padding-top: 6px; font-size: 11px; color: #7a8190;
    border-top: 1px solid rgba(255, 255, 255, 0.1);
  }
  .typing { display: inline-flex; gap: 5px; padding: 2px 0; }
  .typing span {
    width: 7px; height: 7px; border-radius: 50%; background: #8a90a2;
    animation: typing-bounce 1.2s infinite ease-in-out both;
  }
  .typing span:nth-child(2) { animation-delay: 0.15s; }
  .typing span:nth-child(3) { animation-delay: 0.3s; }
  @keyframes typing-bounce {
    0%, 80%, 100% { transform: translateY(0); opacity: 0.4; }
    40% { transform: translateY(-5px); opacity: 1; }
  }
  form { display: flex; gap: 8px; padding: 14px 20px; border-top: 1px solid #232733; }
  input {
    flex: 1; padding: 10px 14px; border-radius: 10px; border: 1px solid #2b3040;
    background: #14171f; color: inherit; font: inherit;
  }
  input:focus { outline: none; border-color: #3b6cf6; }
  button {
    padding: 10px 18px; border: 0; border-radius: 10px; background: #3b6cf6; color: #fff;
    font: inherit; font-weight: 600; cursor: pointer;
  }
  button:disabled { opacity: .5; cursor: default; }
</style>
</head>
<body>
<main>
  <header>
    <h1>Convoy support chat</h1>
    <p>Try: "where is order o123?" · "can I get a refund?" · "hey there"</p>
  </header>
  <div id="log"></div>
  <form id="form" autocomplete="off">
    <input id="input" placeholder="Ask about an order, billing, anything…" autofocus />
    <button id="send" type="submit">Send</button>
  </form>
</main>
<script>
  // Keep one session id for the life of the tab → memory works across turns.
  const sessionId = 'web-' + Math.random().toString(36).slice(2);
  const log = document.getElementById('log');
  const form = document.getElementById('form');
  const input = document.getElementById('input');
  const send = document.getElementById('send');

  function scrollDown() { log.scrollTop = log.scrollHeight; }

  // Each bubble holds a .text node (the message) and, for assistant turns, a
  // .meta footer underneath — both inside the bubble.
  function addBubble(role) {
    const row = document.createElement('div');
    row.className = 'row ' + role;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const text = document.createElement('div');
    text.className = 'text';
    bubble.appendChild(text);
    row.appendChild(bubble);
    log.appendChild(row);
    scrollDown();
    return { bubble, text };
  }

  function addMeta(bubble, data) {
    const meta = document.createElement('div');
    meta.className = 'meta';
    const parts = [data.agentId];
    if (data.outcome) parts.push(data.outcome);
    if (data.toolsUsed && data.toolsUsed.length) parts.push(data.toolsUsed.join(', '));
    if (data.costUsd != null) parts.push('$' + data.costUsd.toFixed(6));
    meta.textContent = parts.join('  ·  ');
    bubble.appendChild(meta);
    scrollDown();
  }

  // Minimal, XSS-safe markdown: HTML is escaped first, then a small set of
  // tokens (bold, italic, headings, lists, line breaks) becomes safe tags.
  function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function inline(t) {
    return t
      .replace(/\\*\\*(.+?)\\*\\*/g, '\\u0001$1\\u0002')
      .replace(/\\*([^*\\n]+?)\\*/g, '<em>$1</em>')
      .replace(/\\u0001/g, '<strong>').replace(/\\u0002/g, '</strong>');
  }
  function renderMarkdown(src) {
    const lines = esc(src).split('\\n');
    const out = []; let list = null; let para = [];
    const closeList = () => { if (list) { out.push('</' + list + '>'); list = null; } };
    const flush = () => { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } };
    for (const raw of lines) {
      const line = raw.replace(/\\s+$/, '');
      const h = line.match(/^(#{1,3})\\s+(.*)$/);
      const ul = line.match(/^\\s*[-•]\\s+(.*)$/);
      const ol = line.match(/^\\s*\\d+\\.\\s+(.*)$/);
      if (h) { flush(); closeList(); const n = Math.min(h[1].length + 2, 6); out.push('<h' + n + '>' + inline(h[2]) + '</h' + n + '>'); }
      else if (ul) { flush(); if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push('<li>' + inline(ul[1]) + '</li>'); }
      else if (ol) { flush(); if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + inline(ol[1]) + '</li>'); }
      else if (!line.trim()) { flush(); closeList(); }
      else para.push(line);
    }
    flush(); closeList();
    return out.join('');
  }

  async function ask(message) {
    addBubble('user').text.textContent = message;            // user message: plain text
    const { bubble, text } = addBubble('assistant');
    // Bouncing-dots "thinking" indicator — replaced by the first streamed token.
    text.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
    let full = '';

    const res = await fetch('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, sessionId }),
    });

    // Read the SSE stream manually and append tokens as they land.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line.
      const frames = buffer.split('\\n\\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const data = JSON.parse(line.slice(6));
        if (data.token) {
          full += data.token;            // stream plain text live…
          text.textContent = full;
          scrollDown();
        } else if (data.done) {
          text.className = 'text md';     // …then render the final markdown
          text.innerHTML = renderMarkdown(full);
          addMeta(bubble, data);
        } else if (data.error) {
          text.textContent = full + '\\n[error] ' + data.error;
        }
      }
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    input.value = '';
    send.disabled = input.disabled = true;
    try {
      await ask(message);
    } catch (err) {
      console.error(err);
    } finally {
      send.disabled = input.disabled = false;
      input.focus();
    }
  });
</script>
</body>
</html>`;

// ── HTTP server ──────────────────────────────────────────────────────────────
const server = createServer((req, res) => {
  // GET / → the chat page.
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }

  // POST /chat → run convoy and stream tokens back as SSE.
  if (req.method === 'POST' && req.url === '/chat') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', async () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);

      // Client disconnect → abort the LLM call (and stop billing for tokens).
      // Listen on the RESPONSE close (not req: once the POST body is read, req
      // emits 'close' immediately, which would abort the call before it starts).
      // Guard on writableFinished so a normal res.end() doesn't trigger an abort.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });

      let parsed: { message?: string; sessionId?: string };
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        send({ error: 'invalid JSON body' });
        res.end();
        return;
      }
      const message = parsed.message ?? '';
      const sessionId = parsed.sessionId ?? 'anon';

      try {
        const result = await convoy.run({
          message,
          sessionId,
          signal: controller.signal,
          // Stream each text delta straight to the browser.
          onChunk: (token) => send({ token }),
        });
        send({
          done: true,
          agentId: result.agentId,
          outcome: result.outcome,
          toolsUsed: result.toolsUsed,
          costUsd: result.costUsd,
        });
      } catch (err) {
        send({ error: (err as Error)?.message ?? 'run failed' });
      }
      res.end();
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => {
  console.log(`Convoy web example (${provider}) on http://localhost:${port}`);
});
