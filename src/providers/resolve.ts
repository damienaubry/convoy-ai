/**
 * Convoy — provider resolution.
 *
 * Lets `createConvoy` accept a convenient string (`'openai'` / `'anthropic'`)
 * OR a fully-configured `Provider` instance. Crucially, a string is resolved
 * HERE, at pipeline-construction time, into a concrete instance — it is NOT a
 * global switch every call reads. Two pipelines can run two providers, and you
 * can still pass `anthropicProvider({ apiKey, models })` for full control or a
 * mock in tests.
 */

import type { Provider } from './base.js';
import { openaiProvider } from './openai.js';
import { anthropicProvider } from './anthropic.js';

/** A built-in provider name, or a ready-made `Provider`. */
export type ProviderInput = Provider | 'openai' | 'anthropic';

/**
 * Resolve a provider input to a concrete `Provider`. String shorthands use the
 * provider's default options (API key from the environment); for anything more
 * (custom key, model aliases, injected client) pass the factory result instead.
 */
export function resolveProvider(input: ProviderInput): Provider {
  if (typeof input !== 'string') return input;
  if (input === 'openai') return openaiProvider();
  if (input === 'anthropic') return anthropicProvider();
  throw new Error(
    `[convoy] Unknown provider "${input}". Use 'openai', 'anthropic', or a Provider instance.`,
  );
}
