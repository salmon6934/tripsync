'use client';

import { useEffect, useRef } from 'react';
import { useSocketContext, type ConnectionStatus } from '@/components/SocketProvider';

export type { ConnectionStatus };

interface UseSocketOptions {
  tripId?: string;
  token?: string | undefined;
  onReconnect?: () => void;
  /** Only TripLayout sets this to true so sub-tab switches never leave the room. */
  manageRoom?: boolean;
}

/**
 * Consumes the app-level SocketProvider singleton without creating or
 * destroying WebSocket connections per page/tab.
 */
export function useSocket(options: UseSocketOptions = {}) {
  const { tripId, onReconnect, manageRoom = false } = options;
  const ctx = useSocketContext();
  const onReconnectRef = useRef(onReconnect);

  useEffect(() => {
    onReconnectRef.current = onReconnect;
  }, [onReconnect]);

  useEffect(() => {
    if (!ctx || !onReconnect) return;
    return ctx.registerReconnectHandler(() => {
      onReconnectRef.current?.();
    });
  }, [ctx, Boolean(onReconnect)]);

  useEffect(() => {
    if (!ctx || !manageRoom || !tripId) return;
    ctx.joinTrip(tripId);
    return () => {
      ctx.leaveTrip(tripId);
    };
  }, [ctx, manageRoom, tripId]);

  return {
    socket: ctx?.socket ?? null,
    status: ctx?.status ?? ('disconnected' as ConnectionStatus),
  };
}
