'use client';

import { useCallback } from 'react';

/**
 * Provides an optimistic update mechanism: applies a change immediately to local state,
 * then reverts if the server rejects the operation.
 *
 * Uses per-invocation local snapshot capture (instead of a shared ref) so
 * overlapping mutations cannot clobber each other's rollback state.
 */
export function useOptimisticUpdate<T>(setState: React.Dispatch<React.SetStateAction<T>>) {
  const applyOptimistic = useCallback(
    async (
      optimisticUpdater: (prev: T) => T,
      serverAction: () => Promise<{ ok?: boolean; error?: string }>,
      rollbackUpdater?: (prev: T, snapshot: T) => T,
    ): Promise<{ ok: boolean; error?: string }> => {
      let snapshot: T | undefined;
      let captured = false;

      setState((prev) => {
        snapshot = prev;
        captured = true;
        return optimisticUpdater(prev);
      });

      const revert = () => {
        if (!captured) return;
        const capturedSnapshot = snapshot as T;
        setState((prev) =>
          rollbackUpdater ? rollbackUpdater(prev, capturedSnapshot) : capturedSnapshot,
        );
      };

      try {
        const response = await serverAction();

        if (!response.ok) {
          revert();
          return { ok: false, error: response.error };
        }

        return { ok: true };
      } catch {
        revert();
        return { ok: false, error: 'Network error' };
      }
    },
    [setState],
  );

  return { applyOptimistic };
}
