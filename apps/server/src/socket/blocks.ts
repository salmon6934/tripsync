import { Server as SocketIOServer, Socket } from 'socket.io';
import {
  createBlock,
  updateBlock,
  updateBlockWithCas,
  moveBlock,
  deleteBlock,
  CreateBlockInput,
  UpdateBlockInput,
} from '../services/itinerary.service.js';
import {
  createBlockSchema,
  updateBlockSchema,
  moveBlockSchema,
} from '../validation/schemas.js';
import { db } from '../db/index.js';
import { activityBlocks } from '../db/schema.js';
import { and, eq } from 'drizzle-orm';
import { checkSocketRateLimit } from '../middleware/rate-limit.js';
import { notifyTripMembers } from '../services/notification.service.js';
import { getTripCurrency } from '../services/trip.service.js';
import { requireSocketTripRole } from './authz.js';

/**
 * Registers real-time block event handlers on a socket connection.
 * Handles create, update, move, and delete operations with last-write-wins
 * conflict resolution for concurrent edits.
 */
export function registerBlockHandlers(io: SocketIOServer, socket: Socket) {
  const userId = socket.data.userId as string;

  /**
   * block:create — Creates a new activity block, persists to DB, then broadcasts.
   */
  socket.on('block:create', async (data: any, callback?: (response: any) => void) => {
    try {
      const authz = await requireSocketTripRole(socket, ['owner', 'editor']);
      if (!authz.ok) {
        callback?.({ error: authz.error, message: authz.message });
        return;
      }
      const { tripId } = authz;

      // Rate limit check
      if (!checkSocketRateLimit(userId)) {
        callback?.({ error: 'RATE_LIMIT_EXCEEDED', message: 'Too many mutations, please slow down' });
        return;
      }

      // Validate input
      const parsed = createBlockSchema.safeParse(data);
      if (!parsed.success) {
        callback?.({ error: 'VALIDATION_ERROR', message: 'Invalid block data', details: parsed.error.flatten() });
        return;
      }

      const tripCurrency = await getTripCurrency(tripId);
      const input: CreateBlockInput = {
        ...(parsed.data as CreateBlockInput),
        currency: tripCurrency,
      };

      // Persist to DB (dayId must belong to tripId)
      const block = await createBlock(input.dayId, tripId, input, userId);
      if (!block) {
        callback?.({ error: 'DAY_NOT_FOUND', message: 'Day not found in this trip' });
        return;
      }

      // Acknowledge sender with success
      callback?.({ ok: true, block });

      // Broadcast to room excluding sender
      socket.to(`trip:${tripId}`).emit('block:created', { block, userId });

      // Create notifications for other trip members
      const notifications = await notifyTripMembers(
        tripId,
        userId,
        'block_created',
        'New activity added',
        `"${block.title}" was added to the itinerary`
      );

      // Emit real-time notification to each recipient's user room
      for (const notif of notifications) {
        io.to(`user:${notif.userId}`).emit('notification:new', notif);
      }
    } catch (error) {
      console.error('block:create error:', error);
      callback?.({ error: 'INTERNAL_ERROR', message: 'Failed to create block' });
    }
  });

  /**
   * block:update — Updates a block with last-write-wins conflict resolution.
   * Compares incoming updatedAt with current DB updatedAt. If incoming is older, rejects.
   */
  socket.on('block:update', async (data: any, callback?: (response: any) => void) => {
    try {
      const authz = await requireSocketTripRole(socket, ['owner', 'editor']);
      if (!authz.ok) {
        callback?.({ error: authz.error, message: authz.message });
        return;
      }
      const { tripId } = authz;

      // Rate limit check
      if (!checkSocketRateLimit(userId)) {
        callback?.({ error: 'RATE_LIMIT_EXCEEDED', message: 'Too many mutations, please slow down' });
        return;
      }

      const { blockId, baseVersion, updatedAt: clientUpdatedAt, ...updateData } = data || {};

      if (!blockId || typeof blockId !== 'string') {
        callback?.({ error: 'VALIDATION_ERROR', message: 'blockId is required' });
        return;
      }

      // Validate update fields
      const parsed = updateBlockSchema.safeParse(updateData);
      if (!parsed.success) {
        callback?.({ error: 'VALIDATION_ERROR', message: 'Invalid update data', details: parsed.error.flatten() });
        return;
      }

      // Primary path: atomic integer version Compare-And-Swap
      if (baseVersion !== undefined) {
        if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1) {
          callback?.({ error: 'VALIDATION_ERROR', message: 'baseVersion must be a positive integer' });
          return;
        }

        const cas = await updateBlockWithCas(
          blockId,
          parsed.data as UpdateBlockInput,
          baseVersion,
          userId,
          tripId
        );

        if (cas.status === 'not_found') {
          callback?.({ error: 'BLOCK_NOT_FOUND', message: 'Block not found' });
          return;
        }
        if (cas.status === 'conflict') {
          callback?.({ error: 'CONFLICT', message: 'A newer version exists', block: cas.block });
          return;
        }

        callback?.({ ok: true, block: cas.block });
        socket.to(`trip:${tripId}`).emit('block:updated', { block: cas.block, userId });
        return;
      }

      // Legacy fallback: timestamp check when baseVersion is omitted
      if (clientUpdatedAt) {
        const [existing] = await db
          .select({ updatedAt: activityBlocks.updatedAt })
          .from(activityBlocks)
          .where(and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId)));

        if (!existing) {
          callback?.({ error: 'BLOCK_NOT_FOUND', message: 'Block not found' });
          return;
        }

        const clientTime = new Date(clientUpdatedAt).getTime();
        const dbTime = existing.updatedAt.getTime();

        if (clientTime < dbTime) {
          // Client's version is older — reject with current state
          const [current] = await db
            .select()
            .from(activityBlocks)
            .where(and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId)));
          callback?.({ error: 'CONFLICT', message: 'A newer version exists', block: current });
          return;
        }
      }

      // Persist update (scoped to tripId)
      const block = await updateBlock(blockId, parsed.data as UpdateBlockInput, userId, tripId);
      if (!block) {
        callback?.({ error: 'BLOCK_NOT_FOUND', message: 'Block not found' });
        return;
      }

      // Acknowledge sender
      callback?.({ ok: true, block });

      // Broadcast to room excluding sender
      socket.to(`trip:${tripId}`).emit('block:updated', { block, userId });
    } catch (error) {
      console.error('block:update error:', error);
      callback?.({ error: 'INTERNAL_ERROR', message: 'Failed to update block' });
    }
  });

  /**
   * block:move — Moves a block to a different day/position.
   */
  socket.on('block:move', async (data: any, callback?: (response: any) => void) => {
    try {
      const authz = await requireSocketTripRole(socket, ['owner', 'editor']);
      if (!authz.ok) {
        callback?.({ error: authz.error, message: authz.message });
        return;
      }
      const { tripId } = authz;

      // Rate limit check
      if (!checkSocketRateLimit(userId)) {
        callback?.({ error: 'RATE_LIMIT_EXCEEDED', message: 'Too many mutations, please slow down' });
        return;
      }

      // Validate input
      const parsed = moveBlockSchema.safeParse(data);
      if (!parsed.success) {
        callback?.({ error: 'VALIDATION_ERROR', message: 'Invalid move data', details: parsed.error.flatten() });
        return;
      }

      const { blockId, targetDayId, beforeBlockId, afterBlockId, targetPosition } = parsed.data;
      let rebalancedBlocks: any[] | undefined;

      // Persist move (scoped to tripId)
      const block = await moveBlock(
        blockId,
        targetDayId,
        {
          beforeBlockId,
          afterBlockId,
          targetPosition,
          onRebalanced: (blocks) => {
            rebalancedBlocks = blocks;
          },
        },
        userId,
        tripId
      );
      if (!block) {
        callback?.({ error: 'BLOCK_NOT_FOUND', message: 'Block not found' });
        return;
      }

      // Acknowledge sender
      callback?.({ ok: true, block, ...(rebalancedBlocks ? { rebalancedBlocks } : {}) });

      // Broadcast to room excluding sender (or full day reorder on rebalance)
      if (rebalancedBlocks) {
        io.to(`trip:${tripId}`).emit('day:reordered', {
          dayId: targetDayId,
          blocks: rebalancedBlocks,
          userId,
        });
      } else {
        socket.to(`trip:${tripId}`).emit('block:moved', { block, userId });
      }

      // Create notifications for other trip members
      const notifications = await notifyTripMembers(
        tripId,
        userId,
        'block_moved',
        'Activity moved',
        `"${block.title}" was moved in the itinerary`
      );

      // Emit real-time notification to each recipient's user room
      for (const notif of notifications) {
        io.to(`user:${notif.userId}`).emit('notification:new', notif);
      }
    } catch (error) {
      console.error('block:move error:', error);
      callback?.({ error: 'INTERNAL_ERROR', message: 'Failed to move block' });
    }
  });

  /**
   * block:delete — Deletes a block after persisting to DB.
   */
  socket.on('block:delete', async (data: any, callback?: (response: any) => void) => {
    try {
      const authz = await requireSocketTripRole(socket, ['owner', 'editor']);
      if (!authz.ok) {
        callback?.({ error: authz.error, message: authz.message });
        return;
      }
      const { tripId } = authz;

      // Rate limit check
      if (!checkSocketRateLimit(userId)) {
        callback?.({ error: 'RATE_LIMIT_EXCEEDED', message: 'Too many mutations, please slow down' });
        return;
      }

      const { blockId } = data || {};

      if (!blockId || typeof blockId !== 'string') {
        callback?.({ error: 'VALIDATION_ERROR', message: 'blockId is required' });
        return;
      }

      // Persist deletion (scoped to tripId)
      const block = await deleteBlock(blockId, userId, tripId);
      if (!block) {
        callback?.({ error: 'BLOCK_NOT_FOUND', message: 'Block not found' });
        return;
      }

      // Acknowledge sender
      callback?.({ ok: true, block });

      // Broadcast to room excluding sender
      socket.to(`trip:${tripId}`).emit('block:deleted', { blockId: block.id, userId });

      // Create notifications for other trip members
      const notifications = await notifyTripMembers(
        tripId,
        userId,
        'block_deleted',
        'Activity removed',
        `"${block.title}" was removed from the itinerary`
      );

      // Emit real-time notification to each recipient's user room
      for (const notif of notifications) {
        io.to(`user:${notif.userId}`).emit('notification:new', notif);
      }
    } catch (error) {
      console.error('block:delete error:', error);
      callback?.({ error: 'INTERNAL_ERROR', message: 'Failed to delete block' });
    }
  });
}
