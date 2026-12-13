import { eq, asc, and, desc, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { days, activityBlocks, expenses } from '../db/schema.js';
import { logActivityAndBroadcast } from './activity-feed.service.js';

// ─── Day Generation ──────────────────────────────────────────────────────────

/**
 * Generates Day entries for each date in the trip's date range.
 * Inserts one row per date with sequential dayNumber starting at 1.
 */
type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;

export async function generateDays(
  tripId: string,
  startDate: Date,
  endDate: Date,
  executor: DbExecutor = db
) {
  const dayRows: { tripId: string; date: string; dayNumber: number }[] = [];
  const current = new Date(startDate);
  let dayNumber = 1;

  while (current <= endDate) {
    dayRows.push({
      tripId,
      date: current.toISOString().split('T')[0],
      dayNumber,
    });
    current.setDate(current.getDate() + 1);
    dayNumber++;
  }

  if (dayRows.length === 0) {
    return [];
  }

  const inserted = await executor.insert(days).values(dayRows).returning();
  return inserted;
}

// ─── Fractional Indexing ─────────────────────────────────────────────────────

export const MIN_POSITION_GAP = 1e-9;

/**
 * Calculates a position value between two existing positions using fractional indexing.
 * Used for ordering activity blocks without rewriting all positions on reorder.
 */
export function calculatePosition(before: number | null, after: number | null): number {
  if (before === null && after === null) return 1.0;
  if (before === null) return after! / 2;
  if (after === null) return before + 1.0;
  return (before + after) / 2;
}

// ─── Days with Blocks ────────────────────────────────────────────────────────

/**
 * Fetches all days for a trip with their activity blocks.
 * Days are sorted by dayNumber ascending.
 * Blocks within each day are sorted by position ascending.
 */
export async function getDaysWithBlocks(tripId: string) {
  const allDays = await db
    .select()
    .from(days)
    .where(eq(days.tripId, tripId))
    .orderBy(asc(days.dayNumber));

  const allBlocks = await db
    .select()
    .from(activityBlocks)
    .where(eq(activityBlocks.tripId, tripId))
    .orderBy(asc(activityBlocks.position));

  // Group blocks by dayId
  const blocksByDay = new Map<string, typeof allBlocks>();
  for (const block of allBlocks) {
    const existing = blocksByDay.get(block.dayId) ?? [];
    existing.push(block);
    blocksByDay.set(block.dayId, existing);
  }

  return allDays.map((day) => ({
    ...day,
    blocks: blocksByDay.get(day.id) ?? [],
  }));
}


// ─── Activity Block CRUD ─────────────────────────────────────────────────────

export interface CreateBlockInput {
  title: string;
  description?: string | null;
  category: 'food' | 'travel' | 'stay' | 'activity';
  startTime?: string | null;
  endTime?: string | null;
  locationName?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  estimatedCost?: number | null;
  currency?: string;
  dayId: string;
}

export interface UpdateBlockInput {
  title?: string;
  description?: string | null;
  category?: 'food' | 'travel' | 'stay' | 'activity';
  startTime?: string | null;
  endTime?: string | null;
  locationName?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  estimatedCost?: number | null;
  currency?: string;
}

/**
 * Creates an activity block in a day. Assigns position using fractional indexing,
 * appending to the end by default.
 */
export async function createBlock(dayId: string, tripId: string, input: CreateBlockInput, createdBy: string) {
  const block = await db.transaction(async (tx) => {
    // Verify the target day actually belongs to this trip before inserting.
    const [day] = await tx
      .select({ id: days.id })
      .from(days)
      .where(and(eq(days.id, dayId), eq(days.tripId, tripId)));

    if (!day) {
      return null;
    }

    // Find the max position of existing blocks in this day
    const existingBlocks = await tx
      .select({ position: activityBlocks.position })
      .from(activityBlocks)
      .where(eq(activityBlocks.dayId, dayId))
      .orderBy(desc(activityBlocks.position));

    const maxPosition = existingBlocks.length > 0 ? existingBlocks[0].position : null;
    const position = calculatePosition(maxPosition, null);

    const [created] = await tx
      .insert(activityBlocks)
      .values({
        dayId,
        tripId,
        title: input.title,
        description: input.description ?? null,
        category: input.category,
        startTime: input.startTime ?? null,
        endTime: input.endTime ?? null,
        locationName: input.locationName ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        estimatedCost: input.estimatedCost ?? null,
        currency: input.currency ?? 'INR',
        position,
        createdBy,
      })
      .returning();

    return created;
  });

  if (!block) return null;

  // Log activity + broadcast a live feed entry (non-blocking)
  logActivityAndBroadcast(tripId, createdBy, 'created', 'activity_block', block.id, {
    title: input.title,
  }).catch(() => {});

  return block;
}

/**
 * Partially updates an activity block's fields.
 * Returns null if the block is not found.
 */
export async function updateBlock(
  blockId: string,
  input: UpdateBlockInput,
  userId?: string,
  tripId?: string
) {
  const blockFilter = tripId
    ? and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId))
    : eq(activityBlocks.id, blockId);

  const updateData: Record<string, any> = {};

  if (input.title !== undefined) updateData.title = input.title;
  if (input.description !== undefined) updateData.description = input.description;
  if (input.category !== undefined) updateData.category = input.category;
  if (input.startTime !== undefined) updateData.startTime = input.startTime;
  if (input.endTime !== undefined) updateData.endTime = input.endTime;
  if (input.locationName !== undefined) updateData.locationName = input.locationName;
  if (input.latitude !== undefined) updateData.latitude = input.latitude;
  if (input.longitude !== undefined) updateData.longitude = input.longitude;
  if (input.estimatedCost !== undefined) updateData.estimatedCost = input.estimatedCost;
  if (input.currency !== undefined) updateData.currency = input.currency;

  if (Object.keys(updateData).length === 0) {
    // Nothing to update, just fetch the existing block
    const [existing] = await db
      .select()
      .from(activityBlocks)
      .where(blockFilter);
    return existing ?? null;
  }

  updateData.updatedAt = new Date();
  updateData.version = sql`${activityBlocks.version} + 1`;
  if (userId) updateData.lastEditedBy = userId;

  const [updated] = await db
    .update(activityBlocks)
    .set(updateData)
    .where(blockFilter)
    .returning();

  if (updated && userId) {
    // Log activity + broadcast a live feed entry (non-blocking)
    logActivityAndBroadcast(updated.tripId, userId, 'updated', 'activity_block', blockId, {
      title: updated.title,
    }).catch(() => {});
  }

  return updated ?? null;
}

export type CasUpdateResult =
  | { status: 'ok'; block: typeof activityBlocks.$inferSelect }
  | { status: 'conflict'; block: typeof activityBlocks.$inferSelect }
  | { status: 'not_found' };

/**
 * Atomically updates an activity block using Compare-And-Swap on `version`.
 * Executes `UPDATE ... WHERE id = $1 AND trip_id = $2 AND version = $3` so two
 * parallel edits targeting the same version cannot both succeed.
 */
export async function updateBlockWithCas(
  blockId: string,
  input: UpdateBlockInput,
  baseVersion: number,
  userId: string,
  tripId: string
): Promise<CasUpdateResult> {
  const tripFilter = and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId));

  const updateData: Record<string, any> = {};
  if (input.title !== undefined) updateData.title = input.title;
  if (input.description !== undefined) updateData.description = input.description;
  if (input.category !== undefined) updateData.category = input.category;
  if (input.startTime !== undefined) updateData.startTime = input.startTime;
  if (input.endTime !== undefined) updateData.endTime = input.endTime;
  if (input.locationName !== undefined) updateData.locationName = input.locationName;
  if (input.latitude !== undefined) updateData.latitude = input.latitude;
  if (input.longitude !== undefined) updateData.longitude = input.longitude;
  if (input.estimatedCost !== undefined) updateData.estimatedCost = input.estimatedCost;
  if (input.currency !== undefined) updateData.currency = input.currency;

  if (Object.keys(updateData).length === 0) {
    const [existing] = await db.select().from(activityBlocks).where(tripFilter);
    if (!existing) return { status: 'not_found' };
    if (existing.version !== baseVersion) return { status: 'conflict', block: existing };
    return { status: 'ok', block: existing };
  }

  updateData.updatedAt = new Date();
  updateData.lastEditedBy = userId;
  updateData.version = sql`${activityBlocks.version} + 1`;

  const [updated] = await db
    .update(activityBlocks)
    .set(updateData)
    .where(and(tripFilter, eq(activityBlocks.version, baseVersion)))
    .returning();

  if (updated) {
    logActivityAndBroadcast(updated.tripId, userId, 'updated', 'activity_block', blockId, {
      title: updated.title,
    }).catch(() => {});
    return { status: 'ok', block: updated };
  }

  const [current] = await db.select().from(activityBlocks).where(tripFilter);
  if (!current) return { status: 'not_found' };
  return { status: 'conflict', block: current };
}

// ─── Drag-and-Drop Reordering ────────────────────────────────────────────────

/**
 * Moves a block to a different day and/or position.
 * Updates the block's dayId and position, and sets updatedAt.
 * Returns null if the block is not found.
 */
export interface MoveBlockOptions {
  beforeBlockId?: string | null;
  afterBlockId?: string | null;
  targetPosition?: number;
  onRebalanced?: (blocks: (typeof activityBlocks.$inferSelect)[]) => void;
}

/**
 * Moves a block to a different day and/or position inside a DB transaction.
 * When neighbor IDs (`beforeBlockId` / `afterBlockId`) are provided, computes
 * the fractional midpoint server-side and automatically rebalances the day to
 * `1.0, 2.0, ...` if float precision is exhausted (< 1e-9) or keys collide.
 */
export async function moveBlock(
  blockId: string,
  targetDayId: string,
  optionsOrPosition: number | MoveBlockOptions,
  userId?: string,
  tripId?: string
) {
  const txResult = await db.transaction(async (tx) => {
    const blockFilter = tripId
      ? and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId))
      : eq(activityBlocks.id, blockId);

    const [existing] = await tx
      .select()
      .from(activityBlocks)
      .where(blockFilter);

    if (!existing) return null;

    const effectiveTripId = tripId ?? existing.tripId;
    const sourceDayId = existing.dayId;

    // Verify the target day belongs to the same trip when trip-scoped or cross-day.
    if (tripId || targetDayId !== sourceDayId) {
      const [targetDay] = await tx
        .select({ id: days.id })
        .from(days)
        .where(and(eq(days.id, targetDayId), eq(days.tripId, effectiveTripId)));

      if (!targetDay) return null;
    }

    let updated: typeof activityBlocks.$inferSelect | undefined;
    let rebalancedBlocks: (typeof activityBlocks.$inferSelect)[] | undefined;

    if (
      typeof optionsOrPosition === 'number' ||
      (optionsOrPosition.beforeBlockId === undefined &&
        optionsOrPosition.afterBlockId === undefined &&
        typeof optionsOrPosition.targetPosition === 'number')
    ) {
      const targetPosition =
        typeof optionsOrPosition === 'number'
          ? optionsOrPosition
          : optionsOrPosition.targetPosition!;

      const [row] = await tx
        .update(activityBlocks)
        .set({
          dayId: targetDayId,
          position: targetPosition,
          updatedAt: new Date(),
          version: sql`${activityBlocks.version} + 1`,
        })
        .where(blockFilter)
        .returning();
      updated = row;
    } else {
      const { beforeBlockId = null, afterBlockId = null } = optionsOrPosition;

      // Lock/read current target-day blocks in order to avoid concurrent tie collisions.
      const dayBlocks = await tx
        .select({ id: activityBlocks.id, position: activityBlocks.position })
        .from(activityBlocks)
        .where(
          and(
            eq(activityBlocks.dayId, targetDayId),
            eq(activityBlocks.tripId, effectiveTripId)
          )
        )
        .orderBy(asc(activityBlocks.position))
        .for('update');

      const remaining = dayBlocks.filter((b) => b.id !== blockId);
      const beforeIdx = beforeBlockId ? remaining.findIndex((b) => b.id === beforeBlockId) : -1;
      const afterIdx = afterBlockId ? remaining.findIndex((b) => b.id === afterBlockId) : -1;

      let beforePos: number | null = beforeIdx >= 0 ? remaining[beforeIdx].position : null;
      let afterPos: number | null = afterIdx >= 0 ? remaining[afterIdx].position : null;

      // Recover gracefully if one neighbor moved/deleted concurrently.
      if (beforeIdx >= 0 && afterIdx < 0 && beforeIdx + 1 < remaining.length) {
        afterPos = remaining[beforeIdx + 1].position;
      } else if (afterIdx >= 0 && beforeIdx < 0 && afterIdx - 1 >= 0) {
        beforePos = remaining[afterIdx - 1].position;
      } else if (beforeIdx < 0 && afterIdx < 0 && remaining.length > 0) {
        if (!afterBlockId && !beforeBlockId) {
          beforePos = remaining[remaining.length - 1].position;
        } else if (beforeBlockId) {
          beforePos = remaining[remaining.length - 1].position;
        } else {
          afterPos = remaining[0].position;
        }
      }

      const candidatePos = calculatePosition(beforePos, afterPos);
      const invertedNeighbors =
        beforePos !== null && afterPos !== null && beforePos >= afterPos;
      const gapExhausted =
        (beforePos !== null &&
          afterPos !== null &&
          Math.abs(afterPos - beforePos) < MIN_POSITION_GAP) ||
        (beforePos === null && afterPos !== null && afterPos < MIN_POSITION_GAP);
      const collides =
        candidatePos === beforePos ||
        candidatePos === afterPos ||
        remaining.some((b) => b.position === candidatePos);

      if (invertedNeighbors || gapExhausted || collides) {
        const orderedIds = remaining.map((b) => b.id);
        let insertIdx = orderedIds.length;
        if (beforeIdx >= 0) {
          insertIdx = beforeIdx + 1;
        } else if (afterIdx >= 0) {
          insertIdx = afterIdx;
        } else if (afterBlockId && !beforeBlockId) {
          insertIdx = 0;
        }
        orderedIds.splice(insertIdx, 0, blockId);

        rebalancedBlocks = [];
        const now = new Date();
        for (let i = 0; i < orderedIds.length; i++) {
          const [row] = await tx
            .update(activityBlocks)
            .set({
              dayId: targetDayId,
              position: i + 1.0,
              updatedAt: now,
            })
            .where(
              and(
                eq(activityBlocks.id, orderedIds[i]),
                eq(activityBlocks.tripId, effectiveTripId)
              )
            )
            .returning();
          if (row) {
            rebalancedBlocks.push(row);
            if (row.id === blockId) updated = row;
          }
        }
      } else {
        const [row] = await tx
          .update(activityBlocks)
          .set({
            dayId: targetDayId,
            position: candidatePos,
            updatedAt: new Date(),
            version: sql`${activityBlocks.version} + 1`,
          })
          .where(blockFilter)
          .returning();
        updated = row;
      }
    }

    return updated ? { updated, sourceDayId, rebalancedBlocks } : null;
  });

  if (!txResult) return null;

  const { updated, sourceDayId, rebalancedBlocks } = txResult;

  if (rebalancedBlocks && typeof optionsOrPosition === 'object') {
    optionsOrPosition.onRebalanced?.(rebalancedBlocks);
  }

  if (userId && sourceDayId !== targetDayId) {
    let fromDay: number | string = sourceDayId;
    let toDay: number | string = targetDayId;
    try {
      const dayRows = await db
        .select({ id: days.id, dayNumber: days.dayNumber })
        .from(days)
        .where(inArray(days.id, [sourceDayId, targetDayId]));

      const sourceNumber = dayRows.find((d) => d.id === sourceDayId)?.dayNumber;
      const targetNumber = dayRows.find((d) => d.id === targetDayId)?.dayNumber;
      if (sourceNumber !== undefined) fromDay = sourceNumber;
      if (targetNumber !== undefined) toDay = targetNumber;
    } catch (err) {
      console.error('Failed to resolve day numbers for move activity:', err);
    }

    logActivityAndBroadcast(updated.tripId, userId, 'moved', 'activity_block', blockId, {
      title: updated.title,
      fromDay,
      toDay,
    }).catch(() => {});
  }

  return updated;
}

/**
 * Reorders blocks within a day by assigning sequential positions (1.0, 2.0, 3.0, ...)
 * inside a single transaction.
 */
export async function reorderBlocks(dayId: string, blockIds: string[], tripId?: string) {
  return db.transaction(async (tx) => {
    if (tripId) {
      const [day] = await tx
        .select({ id: days.id })
        .from(days)
        .where(and(eq(days.id, dayId), eq(days.tripId, tripId)));
      if (!day) return [];
    }

    const updatedBlocks = [];

    for (let i = 0; i < blockIds.length; i++) {
      const position = i + 1.0;
      const whereClause = tripId
        ? and(
            eq(activityBlocks.id, blockIds[i]),
            eq(activityBlocks.dayId, dayId),
            eq(activityBlocks.tripId, tripId)
          )
        : and(eq(activityBlocks.id, blockIds[i]), eq(activityBlocks.dayId, dayId));

      const [updated] = await tx
        .update(activityBlocks)
        .set({
          position,
          updatedAt: new Date(),
        })
        .where(whereClause)
        .returning();

      if (updated) {
        updatedBlocks.push(updated);
      }
    }

    return updatedBlocks;
  });
}

/**
 * Deletes an activity block. First unlinks any associated expenses
 * inside the same transaction so partial failure cannot leave orphan references.
 */
export async function deleteBlock(blockId: string, userId?: string, tripId?: string) {
  const deleted = await db.transaction(async (tx) => {
    const blockFilter = tripId
      ? and(eq(activityBlocks.id, blockId), eq(activityBlocks.tripId, tripId))
      : eq(activityBlocks.id, blockId);

    const [existing] = await tx
      .select()
      .from(activityBlocks)
      .where(blockFilter);

    if (!existing) return null;

    await tx
      .update(expenses)
      .set({ activityBlockId: null })
      .where(eq(expenses.activityBlockId, blockId));

    const [removed] = await tx
      .delete(activityBlocks)
      .where(blockFilter)
      .returning();

    return removed ?? null;
  });

  if (deleted && userId) {
    logActivityAndBroadcast(deleted.tripId, userId, 'deleted', 'activity_block', blockId, {
      title: deleted.title,
    }).catch(() => {});
  }

  return deleted;
}
