/**
 * Convoy — cost estimation.
 *
 * Unlike systems where the cost table is wired up but the token `usage` is
 * silently discarded (so every estimate is null), Convoy threads real usage
 * out of every provider call and computes cost here. Prices are config, not
 * source: pass your own `PricingTable` to override the defaults.
 *
 * Rates are USD per 1,000,000 tokens — the unit vendors publish.
 */

import type { Usage } from '../types.js';

export interface ModelPrice {
  /** USD per 1M input (prompt) tokens. */
  input: number;
  /** USD per 1M output (completion) tokens. */
  output: number;
}

export type PricingTable = Record<string, ModelPrice>;

/**
 * Default prices for the models Convoy ships aliases for. Treat as a starting
 * point — vendor prices drift; override via `createConvoy({ pricing })`.
 */
export const DEFAULT_PRICING: PricingTable = {
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  // Anthropic
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 0.8, output: 4 },
  'claude-haiku-4-5-20251001': { input: 0.8, output: 4 },
};

/**
 * Estimate the USD cost of a call. Returns `null` for an unknown model (and
 * warns once) rather than silently mispricing against an arbitrary default.
 */
export function estimateCost(
  model: string,
  usage: Usage,
  pricing: PricingTable = DEFAULT_PRICING,
): number | null {
  const price = pricing[model];
  if (!price) {
    warnUnknownModel(model);
    return null;
  }
  return (
    (usage.promptTokens / 1_000_000) * price.input +
    (usage.completionTokens / 1_000_000) * price.output
  );
}

const _warned = new Set<string>();
function warnUnknownModel(model: string): void {
  if (_warned.has(model)) return;
  _warned.add(model);
  console.warn(
    `[convoy] No pricing for model "${model}" — cost will be null. ` +
      `Add it via createConvoy({ pricing: { "${model}": { input, output } } }).`,
  );
}
