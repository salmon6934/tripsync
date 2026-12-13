import { Server as SocketIOServer, Socket } from 'socket.io';
import * as presenceService from '../services/presence.service.js';
import { presenceEditingSchema } from '../validation/schemas.js';

/**
 * Registers presence-related socket event handlers.
 * Handles heartbeat and editing state.
 * Join/leave are handled in the main socket index.ts since they tie into
 * the existing join:trip / disconnect lifecycle.
 */
export function registerPresenceHandlers(io: SocketIOServer, socket: Socket) {
  const userId = socket.data.userId as string;

  /**
   * presence:heartbeat — Refreshes the user's presence TTL in Redis.
   * Client should emit this every 25s to stay "online".
   */
  socket.on('presence:heartbeat', async () => {
    try {
      const tripId = socket.data.tripId as string | undefined;
      if (!tripId) return;

      await presenceService.heartbeat(tripId, userId);
    } catch (error) {
      console.error('presence:heartbeat error:', error);
    }
  });

  /**
   * presence:editing — Updates which block the user is editing.
   * Broadcasts to the room so other users see the editing indicator.
   * Send { blockId: string | null } — null means stopped editing.
   */
  socket.on('presence:editing', async (data: unknown) => {
    try {
      const tripId = socket.data.tripId as string | undefined;
      if (!tripId) return;

      const parsed = presenceEditingSchema.safeParse(data);
      if (!parsed.success) {
        socket.emit('trip:error', {
          error: 'VALIDATION_ERROR',
          message: 'Invalid presence:editing payload',
        });
        return;
      }

      const { blockId } = parsed.data;

      await presenceService.setEditing(tripId, userId, blockId);

      // Broadcast to room excluding sender
      socket.to(`trip:${tripId}`).emit('presence:editing', {
        userId,
        blockId,
      });
    } catch (error) {
      console.error('presence:editing error:', error);
    }
  });
}
