/**
 * Convoy — in-process memory store.
 *
 * An LRU + TTL map. Zero dependencies, good for development, tests and single
 * process deployments. Eviction is O(1) (ES Map insertion order); expired
 * entries are swept lazily on write plus on a low-frequency unref'd timer so it
 * never blocks the request path or pins the event loop open.
 */

import type { Message } from '../types.js';
import type { Store } from './base.js';

export interface MemoryStoreOptions {
  /** Max messages kept per session. Default 20. */
  maxMessages?: number;
  /** Entry TTL in milliseconds. Default 1 hour. */
  ttlMs?: number;
  /** Max number of sessions before LRU eviction. Default 5000. */
  maxSessions?: number;
}

interface Entry {
  data: Message[];
  expiresAt: number;
}

export function memoryStore(opts: MemoryStoreOptions = {}): Store {
  const maxMessages = opts.maxMessages ?? 20;
  const ttlMs = opts.ttlMs ?? 60 * 60 * 1000;
  const maxSessions = opts.maxSessions ?? 5000;
  const cache = new Map<string, Entry>();

  function get(key: string): Message[] | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    // move-to-end = most recently used
    cache.delete(key);
    cache.set(key, entry);
    return entry.data;
  }

  function set(key: string, data: Message[]): void {
    if (cache.has(key)) cache.delete(key);
    if (cache.size >= maxSessions) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  }

  const sweep = setInterval(
    () => {
      const now = Date.now();
      for (const [k, v] of cache) if (now > v.expiresAt) cache.delete(k);
    },
    5 * 60 * 1000,
  );
  sweep.unref?.();

  return {
    async load(sessionId) {
      return get(sessionId) ?? [];
    },
    async append(sessionId, messages) {
      const next = [...(get(sessionId) ?? []), ...messages].slice(-maxMessages);
      set(sessionId, next);
    },
    async save(sessionId, messages) {
      set(sessionId, messages.slice(-maxMessages));
    },
    async clear(sessionId) {
      cache.delete(sessionId);
    },
  };
}
