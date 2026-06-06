/**
 * Convoy — Redis memory store.
 *
 * Duck-typed against a minimal client interface, so Convoy bundles no Redis
 * library: pass your own `ioredis` or `node-redis` instance. History is stored
 * as a JSON blob per session with a TTL.
 */

import type { Message } from '../types.js';
import type { Store } from './base.js';

/** The subset of a Redis client Convoy uses. `ioredis` and `node-redis` both fit. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface RedisStoreOptions {
  maxMessages?: number;
  /** TTL in seconds. Default 1 hour. */
  ttlSeconds?: number;
  /** Key prefix. Default `convoy:session:`. */
  prefix?: string;
}

export function redisStore(redis: RedisLike, opts: RedisStoreOptions = {}): Store {
  const maxMessages = opts.maxMessages ?? 20;
  const ttlSeconds = opts.ttlSeconds ?? 60 * 60;
  const prefix = opts.prefix ?? 'convoy:session:';
  const key = (id: string) => `${prefix}${id}`;

  async function read(sessionId: string): Promise<Message[]> {
    const raw = await redis.get(key(sessionId));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as Message[]) : [];
    } catch {
      return [];
    }
  }

  async function write(sessionId: string, messages: Message[]): Promise<void> {
    const trimmed = messages.slice(-maxMessages);
    // `EX seconds` is supported by both ioredis (positional) and node-redis (object).
    await redis.set(key(sessionId), JSON.stringify(trimmed), 'EX', ttlSeconds);
  }

  return {
    load: read,
    async append(sessionId, messages) {
      const existing = await read(sessionId);
      await write(sessionId, [...existing, ...messages]);
    },
    save: write,
    async clear(sessionId) {
      await redis.del(key(sessionId));
    },
  };
}
