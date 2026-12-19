import { describe, expect, it } from 'bun:test';
import { evictOldestIdleEntries, type PooledEntryBase } from '../../src/core/adapters/session-pool';

function makeEntry(key: string, activeCount = 0): PooledEntryBase {
  return {
    key,
    session: {
      callTool: async () => ({ isError: false, text: '' }),
    },
    tail: Promise.resolve(),
    closed: false,
    activeCount,
  };
}

describe('session-pool LRU eviction safety', () => {
  it('skips active entries and evicts the oldest idle entry', async () => {
    const closed: string[] = [];
    const sessions = new Map<string, PooledEntryBase>([
      ['active-1', makeEntry('active-1', 1)],
      ['idle-1', makeEntry('idle-1', 0)],
      ['idle-2', makeEntry('idle-2', 0)],
    ]);

    await evictOldestIdleEntries(sessions, 3, async (entry) => {
      closed.push(entry.key);
    });

    expect(closed).toEqual(['idle-1']);
    expect(sessions.has('active-1')).toBe(true);
    expect(sessions.has('idle-1')).toBe(false);
    expect(sessions.has('idle-2')).toBe(true);
  });

  it('evicts nothing when every entry is active', async () => {
    const closed: string[] = [];
    const sessions = new Map<string, PooledEntryBase>([
      ['active-1', makeEntry('active-1', 2)],
      ['active-2', makeEntry('active-2', 1)],
    ]);

    await evictOldestIdleEntries(sessions, 2, async (entry) => {
      closed.push(entry.key);
    });

    expect(closed).toEqual([]);
    expect(sessions.size).toBe(2);
  });
});
