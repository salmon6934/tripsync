'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { Socket } from 'socket.io-client';
import type { BlockData } from '@/components/itinerary/SortableBlock';
import { useSocket, type ConnectionStatus } from '@/hooks/useSocket';
import { useTripSync } from '@/hooks/useTripSync';
import { apiFetch } from '@/lib/api';

export interface TripMemberInfo {
  id: string;
  userId: string;
  role: string;
  userName: string;
  userEmail: string;
  userAvatarId: number | null;
}

export interface TripDetailsInfo {
  id: string;
  title: string;
  destination: string;
  startDate: string;
  endDate: string;
  createdBy: string;
  inviteCode: string;
  coverImageUrl: string | null;
  timezone: string | null;
  currency?: string;
}

export interface TripDayData {
  id: string;
  tripId: string;
  date: string;
  dayNumber: number;
  blocks: BlockData[];
}

interface TripDataContextValue {
  tripId: string;
  trip: TripDetailsInfo | null;
  members: TripMemberInfo[];
  days: TripDayData[];
  setDays: React.Dispatch<React.SetStateAction<TripDayData[]>>;
  userRole: string | null;
  loadingTrip: boolean;
  loadingDays: boolean;
  daysError: string;
  refetchTrip: () => Promise<void>;
  refetchMembers: () => Promise<void>;
  refetchDays: () => Promise<void>;
  socket: Socket | null;
  status: ConnectionStatus;
  tripSync: ReturnType<typeof useTripSync>;
}

const TripDataContext = createContext<TripDataContextValue | null>(null);

interface TripDataProviderProps {
  tripId: string;
  token: string | undefined;
  currentUserId: string | undefined;
  children: React.ReactNode;
}

/**
 * Single source of truth for trip metadata, members, and days/blocks across all
 * `/trip/[id]/*` tabs. Keeps `days` synchronized in memory via `useTripSync`
 * instead of refetching `GET /days` on every socket block event.
 */
export function TripDataProvider({
  tripId,
  token,
  currentUserId,
  children,
}: TripDataProviderProps) {
  const [trip, setTrip] = useState<TripDetailsInfo | null>(null);
  const [members, setMembers] = useState<TripMemberInfo[]>([]);
  const [days, setDays] = useState<TripDayData[]>([]);
  const [loadingTrip, setLoadingTrip] = useState(true);
  const [loadingDays, setLoadingDays] = useState(true);
  const [daysError, setDaysError] = useState('');

  const refetchTrip = useCallback(async () => {
    if (!token || !tripId) return;
    try {
      const res = await apiFetch(`/api/trips/${tripId}`, { token });
      if (res.ok) {
        const data = await res.json();
        setTrip(data.trip ?? null);
      }
    } catch {
      /* non-critical */
    } finally {
      setLoadingTrip(false);
    }
  }, [token, tripId]);

  const refetchMembers = useCallback(async () => {
    if (!token || !tripId) return;
    try {
      const res = await apiFetch(`/api/trips/${tripId}/members`, { token });
      if (res.ok) {
        const data = await res.json();
        setMembers(data.members || []);
      }
    } catch {
      /* non-critical */
    }
  }, [token, tripId]);

  const refetchDays = useCallback(async () => {
    if (!token || !tripId) return;
    try {
      const res = await apiFetch(`/api/trips/${tripId}/days`, { token });
      if (!res.ok) throw new Error('Failed to fetch itinerary');
      const data = await res.json();
      setDays(data.days || []);
      setDaysError('');
    } catch (err) {
      setDaysError(err instanceof Error ? err.message : 'Failed to load itinerary');
    } finally {
      setLoadingDays(false);
    }
  }, [token, tripId]);

  useEffect(() => {
    refetchTrip();
    refetchMembers();
    refetchDays();
  }, [refetchTrip, refetchMembers, refetchDays]);

  const { socket, status } = useSocket({
    tripId,
    token,
    manageRoom: true,
    onReconnect: refetchDays,
  });

  const tripSync = useTripSync({
    socket,
    days,
    setDays,
    onResync: refetchDays,
  });

  const userRole = useMemo(() => {
    if (!currentUserId) return null;
    return members.find((m) => m.userId === currentUserId)?.role ?? null;
  }, [members, currentUserId]);

  const value = useMemo<TripDataContextValue>(
    () => ({
      tripId,
      trip,
      members,
      days,
      setDays,
      userRole,
      loadingTrip,
      loadingDays,
      daysError,
      refetchTrip,
      refetchMembers,
      refetchDays,
      socket,
      status,
      tripSync,
    }),
    [
      tripId,
      trip,
      members,
      days,
      userRole,
      loadingTrip,
      loadingDays,
      daysError,
      refetchTrip,
      refetchMembers,
      refetchDays,
      socket,
      status,
      tripSync,
    ]
  );

  return <TripDataContext.Provider value={value}>{children}</TripDataContext.Provider>;
}

export function useTripData(): TripDataContextValue {
  const ctx = useContext(TripDataContext);
  if (!ctx) {
    throw new Error('useTripData must be used inside TripDataProvider');
  }
  return ctx;
}
