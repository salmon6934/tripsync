import type { Socket } from 'socket.io';
import type { TripRole } from '@tripsync/shared';
import { getMembership } from '../services/trip.service.js';
import { uuidSchema } from '../validation/schemas.js';

export type SocketAuthzResult =
  | { ok: true; tripId: string; role: TripRole }
  | { ok: false; error: string; message: string };

/**
 * Verifies that the socket has joined a valid trip room and that the user still
 * holds one of the allowed trip roles in the database (preventing stale
 * permissions after an owner downgrades or removes a member).
 */
export async function requireSocketTripRole(
  socket: Socket,
  allowedRoles: TripRole[]
): Promise<SocketAuthzResult> {
  const tripId = socket.data.tripId;
  const userId = socket.data.userId as string | undefined;

  if (!tripId || typeof tripId !== 'string') {
    return { ok: false, error: 'NOT_IN_TRIP', message: 'You must join a trip first' };
  }

  if (!uuidSchema.safeParse(tripId).success) {
    return { ok: false, error: 'VALIDATION_ERROR', message: 'Invalid tripId' };
  }

  if (!userId) {
    return { ok: false, error: 'AUTH_MISSING_TOKEN', message: 'Authentication required' };
  }

  const membership = await getMembership(tripId, userId);
  if (!membership || !allowedRoles.includes(membership.role as TripRole)) {
    return { ok: false, error: 'TRIP_PERMISSION_DENIED', message: 'Permission denied' };
  }

  socket.data.tripRole = membership.role;
  return { ok: true, tripId, role: membership.role as TripRole };
}
