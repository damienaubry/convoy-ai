/**
 * Convoy — memory interface.
 *
 * Short-term conversational memory is a pluggable `Store`. Convoy ships an
 * in-process store (dev/testing), a Redis store (prod), and a `tiered` combinator
 * that fronts a durable store with a fast one. All speak the canonical `Message`
 * shape — there is exactly one message schema across every tier.
 */

import type { Message } from '../types.js';

export interface Store {
  /** Return the stored history for a session (oldest first). Never throws. */
  load(sessionId: string): Promise<Message[]>;
  /** Append messages, trimming to the store's window. Never throws. */
  append(sessionId: string, messages: Message[]): Promise<void>;
  /** Replace the stored history wholesale (used to warm a cold start). */
  save(sessionId: string, messages: Message[]): Promise<void>;
  /** Drop a session's history. */
  clear(sessionId: string): Promise<void>;
}
