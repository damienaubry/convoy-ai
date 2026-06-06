/**
 * Convoy — provider abstraction.
 *
 * A Provider hides a vendor SDK behind a uniform, OpenAI-shaped interface
 * (the de-facto wire format) and resolves semantic model aliases like
 * `'fast'` / `'smart'` to concrete model ids. Add a vendor by implementing
 * this interface — nothing else in Convoy changes.
 */

import type {
  CompletionRequest,
  CompletionResult,
  ProviderStreamEvent,
} from '../types.js';

/** Map of semantic aliases (e.g. `fast`, `smart`) to concrete model ids. */
export type ModelAliases = Record<string, string>;

export interface Provider {
  /** Stable name, e.g. `'openai'` or `'anthropic'`. Used as a health key. */
  readonly name: string;

  /**
   * Resolve a model alias to a concrete id. Unknown values are returned
   * unchanged (explicit model ids pass straight through).
   */
  resolveModel(alias: string): string;

  /**
   * Stream a completion. Yields text deltas and tool calls as they arrive,
   * and finishes with a single `{ type: 'done', result }` carrying the full
   * assembled content, tool calls and token usage.
   */
  stream(req: CompletionRequest): AsyncIterable<ProviderStreamEvent>;

  /** Non-streaming completion. Used by the router and one-shot calls. */
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

/**
 * Retry transient failures (429, 5xx, overloaded) with exponential backoff.
 * Applied uniformly around every provider call — unlike systems that wrap
 * retry around only one vendor's path.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 500;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === retries) throw err;
      const delay = baseMs * 2 ** attempt;
      await sleep(delay, opts.signal);
    }
  }
  throw lastErr;
}

function isRetryable(err: unknown): boolean {
  const e = err as { status?: number; error?: { error?: { type?: string } } };
  const status = e?.status;
  if (status === 429 || status === 529) return true;
  if (typeof status === 'number' && status >= 500) return true;
  if (e?.error?.error?.type === 'overloaded_error') return true;
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

/** Safe JSON parse used when assembling streamed tool-call arguments. */
export function safeParse(str: string | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(str || '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
