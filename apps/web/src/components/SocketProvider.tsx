'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSession } from 'next-auth/react';
import type { Socket } from 'socket.io-client';
import { destroySocket, getSocket } from '@/lib/socket';
import { handleAuthExpired } from '@/lib/api';

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'reconnecting';

interface SocketContextValue {
  socket: Socket | null;
  status: ConnectionStatus;
  joinTrip: (tripId: string) => void;
  leaveTrip: (tripId: string) => void;
  registerReconnectHandler: (handler: () => void) => () => void;
}

const SocketContext = createContext<SocketContextValue | null>(null);

const TERMINAL_AUTH_ERRORS = new Set([
  'AUTH_SESSION_EXPIRED',
  'AUTH_INVALID_TOKEN',
  'AUTH_MISSING_TOKEN',
]);

/**
 * Manages a single authenticated Socket.io connection per browser tab.
 * Switching trip sub-tabs never destroys this connection; only sign-out or
 * token expiration tears it down.
 */
export function SocketProvider({ children }: { children: React.ReactNode }) {
  const { data: session } = useSession();
  const token = (session as any)?.accessToken as string | undefined;

  const [socket, setSocket] = useState<Socket | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');

  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const delayRef = useRef(1000);
  const isReconnectRef = useRef(false);
  const activeTripIdRef = useRef<string | null>(null);
  const reconnectHandlersRef = useRef<Set<() => void>>(new Set());

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const scheduleReconnect = useCallback(
    (sock: Socket) => {
      clearReconnectTimer();
      setStatus('reconnecting');

      reconnectTimerRef.current = setTimeout(() => {
        if (!sock.connected) {
          sock.connect();
        }
        delayRef.current = Math.min(delayRef.current * 2, 30000);
      }, delayRef.current);
    },
    [clearReconnectTimer]
  );

  useEffect(() => {
    if (!token) {
      clearReconnectTimer();
      destroySocket();
      setSocket(null);
      setStatus('disconnected');
      isReconnectRef.current = false;
      return;
    }

    const sock = getSocket(token);
    setSocket(sock);

    function handleConnect() {
      setStatus('connected');
      delayRef.current = 1000;
      clearReconnectTimer();

      if (activeTripIdRef.current) {
        sock.emit('join:trip', activeTripIdRef.current);
      }

      if (isReconnectRef.current) {
        isReconnectRef.current = false;
        for (const handler of reconnectHandlersRef.current) {
          try {
            handler();
          } catch {
            // Isolate subscriber errors
          }
        }
      }
    }

    function handleDisconnect() {
      setStatus('disconnected');
      isReconnectRef.current = true;
      scheduleReconnect(sock);
    }

    function handleConnectError(err: Error) {
      clearReconnectTimer();
      if (TERMINAL_AUTH_ERRORS.has(err?.message)) {
        setStatus('disconnected');
        destroySocket();
        setSocket(null);
        handleAuthExpired();
        return;
      }
      setStatus('disconnected');
      isReconnectRef.current = true;
      scheduleReconnect(sock);
    }

    sock.on('connect', handleConnect);
    sock.on('disconnect', handleDisconnect);
    sock.on('connect_error', handleConnectError);

    if (!sock.connected) {
      setStatus('connecting');
      sock.connect();
    } else {
      setStatus('connected');
    }

    return () => {
      sock.off('connect', handleConnect);
      sock.off('disconnect', handleDisconnect);
      sock.off('connect_error', handleConnectError);
      clearReconnectTimer();
    };
  }, [token, clearReconnectTimer, scheduleReconnect]);

  useEffect(() => {
    return () => {
      clearReconnectTimer();
      destroySocket();
    };
  }, [clearReconnectTimer]);

  const joinTrip = useCallback(
    (tripId: string) => {
      if (!tripId) return;
      activeTripIdRef.current = tripId;
      if (socket && socket.connected) {
        socket.emit('join:trip', tripId);
      }
    },
    [socket]
  );

  const leaveTrip = useCallback(
    (tripId: string) => {
      if (!tripId) return;
      if (activeTripIdRef.current === tripId) {
        activeTripIdRef.current = null;
      }
      if (socket && socket.connected) {
        socket.emit('leave:trip', tripId);
      }
    },
    [socket]
  );

  const registerReconnectHandler = useCallback((handler: () => void) => {
    reconnectHandlersRef.current.add(handler);
    return () => {
      reconnectHandlersRef.current.delete(handler);
    };
  }, []);

  const value = useMemo<SocketContextValue>(
    () => ({
      socket,
      status,
      joinTrip,
      leaveTrip,
      registerReconnectHandler,
    }),
    [socket, status, joinTrip, leaveTrip, registerReconnectHandler]
  );

  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>;
}

export function useSocketContext(): SocketContextValue | null {
  return useContext(SocketContext);
}
