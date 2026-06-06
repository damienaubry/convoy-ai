import { describe, it, expect } from 'vitest';
import { memoryStore } from '../src/memory/memory.js';
import { tieredStore } from '../src/memory/tiered.js';
import type { Message } from '../src/types.js';

const msg = (content: string): Message => ({ role: 'user', content });

describe('memoryStore', () => {
  it('appends and trims to the window', async () => {
    const store = memoryStore({ maxMessages: 3 });
    await store.append('s', [msg('a'), msg('b')]);
    await store.append('s', [msg('c'), msg('d')]);
    const history = await store.load('s');
    expect(history.map((m) => m.content)).toEqual(['b', 'c', 'd']);
  });

  it('expires entries past their TTL', async () => {
    const store = memoryStore({ ttlMs: -1 }); // already expired on read
    await store.append('s', [msg('a')]);
    expect(await store.load('s')).toEqual([]);
  });

  it('clears a session', async () => {
    const store = memoryStore();
    await store.append('s', [msg('a')]);
    await store.clear('s');
    expect(await store.load('s')).toEqual([]);
  });
});

describe('tieredStore', () => {
  it('hydrates the hot tier from cold on a cold start', async () => {
    const hot = memoryStore();
    const cold = memoryStore();
    await cold.save('s', [msg('persisted')]);

    const tiered = tieredStore(hot, cold);
    const loaded = await tiered.load('s');
    expect(loaded.map((m) => m.content)).toEqual(['persisted']);
    // hot tier should now be warm
    expect((await hot.load('s')).map((m) => m.content)).toEqual(['persisted']);
  });

  it('writes to both tiers', async () => {
    const hot = memoryStore();
    const cold = memoryStore();
    const tiered = tieredStore(hot, cold);
    await tiered.append('s', [msg('x')]);
    expect((await hot.load('s')).map((m) => m.content)).toEqual(['x']);
    expect((await cold.load('s')).map((m) => m.content)).toEqual(['x']);
  });

  it('falls back to cold when the hot tier throws', async () => {
    const cold = memoryStore();
    await cold.save('s', [msg('safe')]);
    const brokenHot = {
      load: async () => {
        throw new Error('redis down');
      },
      append: async () => {
        throw new Error('redis down');
      },
      save: async () => {
        throw new Error('redis down');
      },
      clear: async () => {
        throw new Error('redis down');
      },
    };
    const tiered = tieredStore(brokenHot, cold);
    expect((await tiered.load('s')).map((m) => m.content)).toEqual(['safe']);
    // append must still reach cold despite the hot failure
    await tiered.append('s', [msg('more')]);
    expect((await cold.load('s')).map((m) => m.content)).toEqual(['safe', 'more']);
  });
});
