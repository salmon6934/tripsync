import { describe, it, expect, vi } from 'vitest';

vi.mock('react', () => ({
  useCallback: <T extends (...args: any[]) => any>(fn: T) => fn,
}));

import { useOptimisticUpdate } from './useOptimisticUpdate';

describe('useOptimisticUpdate', () => {
  it('reverts only the failed mutation when overlapping mutations run concurrently', async () => {
    let state = ['initial'];
    const setState: React.Dispatch<React.SetStateAction<string[]>> = (updater) => {
      state = typeof updater === 'function' ? updater(state) : updater;
    };

    const { applyOptimistic } = useOptimisticUpdate(setState);

    let resolveFirst!: (val: { ok?: boolean; error?: string }) => void;
    let resolveSecond!: (val: { ok?: boolean; error?: string }) => void;

    const first = applyOptimistic(
      (prev) => [...prev, 'first'],
      () =>
        new Promise((res) => {
          resolveFirst = res;
        }),
    );

    const second = applyOptimistic(
      (prev) => [...prev, 'second'],
      () =>
        new Promise((res) => {
          resolveSecond = res;
        }),
    );

    expect(state).toEqual(['initial', 'first', 'second']);

    // Action #1 succeeds, Action #2 fails
    resolveFirst({ ok: true });
    await first;
    resolveSecond({ ok: false, error: 'Failed' });
    const res2 = await second;

    expect(res2.ok).toBe(false);
    // Only Action #2 is reverted; Action #1 remains preserved
    expect(state).toEqual(['initial', 'first']);
  });
});
