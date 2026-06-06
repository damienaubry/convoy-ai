/**
 * Convoy — tiered memory store.
 *
 * Fronts a durable "cold" store (e.g. a database) with a fast "hot" store
 * (e.g. Redis). On a cold start the hot tier is empty, so history is hydrated
 * from cold and the hot tier is re-warmed. This is the extraction of a pattern
 * that, in many systems, is hard-wired into the orchestrator — here it is a
 * clean, testable composition of two `Store`s.
 *
 * Writes go to both tiers. If the hot tier throws, the cold tier still holds the
 * source of truth, so nothing is silently lost.
 */

import type { Message } from '../types.js';
import type { Store } from './base.js';

export interface TieredOptions {
  /** When true, swallow hot-tier errors and fall back to cold. Default true. */
  tolerateHotErrors?: boolean;
}

export function tieredStore(hot: Store, cold: Store, opts: TieredOptions = {}): Store {
  const tolerate = opts.tolerateHotErrors ?? true;

  async function tryHot<T>(fn: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (!tolerate) return fn();
    try {
      return await fn();
    } catch {
      return fallback();
    }
  }

  return {
    async load(sessionId) {
      const hotHistory = await tryHot(
        () => hot.load(sessionId),
        () => cold.load(sessionId),
      );
      if (hotHistory.length) return hotHistory;
      // Cold start: hydrate from durable store and re-warm the hot tier.
      const coldHistory = await cold.load(sessionId);
      if (coldHistory.length) {
        await tryHot(
          () => hot.save(sessionId, coldHistory),
          async () => undefined as unknown as void,
        );
      }
      return coldHistory;
    },

    async append(sessionId: string, messages: Message[]) {
      await Promise.all([
        tryHot(
          () => hot.append(sessionId, messages),
          async () => undefined,
        ),
        cold.append(sessionId, messages),
      ]);
    },

    async save(sessionId, messages) {
      await Promise.all([
        tryHot(
          () => hot.save(sessionId, messages),
          async () => undefined,
        ),
        cold.save(sessionId, messages),
      ]);
    },

    async clear(sessionId) {
      await Promise.all([
        tryHot(
          () => hot.clear(sessionId),
          async () => undefined,
        ),
        cold.clear(sessionId),
      ]);
    },
  };
}
