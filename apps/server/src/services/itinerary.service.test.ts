import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock db
const mockReturning = vi.fn();
const mockValues = vi.fn(() => ({ returning: mockReturning }));
const mockInsert = vi.fn(() => ({ values: mockValues }));
const mockOrderBy = vi.fn();
const mockWhereResult = vi.fn();
const mockWhere = vi.fn(() => {
  const result = {
    orderBy: mockOrderBy,
    then: (resolve: any, reject?: any) => mockWhereResult().then(resolve, reject),
  };
  return result;
});
const mockFrom = vi.fn(() => ({ where: mockWhere }));
const mockSelect = vi.fn(() => ({ from: mockFrom }));

// For update and delete
const mockUpdateReturning = vi.fn();
const mockUpdateWhere = vi.fn(() => ({ returning: mockUpdateReturning }));
const mockSet = vi.fn(() => ({ where: mockUpdateWhere }));
const mockUpdate = vi.fn(() => ({ set: mockSet }));

const mockDeleteReturning = vi.fn();
const mockDeleteWhere = vi.fn(() => ({ returning: mockDeleteReturning }));
const mockDeleteFrom = vi.fn(() => ({ where: mockDeleteWhere }));
const mockDelete = vi.fn(() => mockDeleteFrom);

vi.mock('../db/index.js', () => {
  const dbMock: any = {
    insert: (...args: any[]) => (mockInsert as any)(...args),
    select: (...args: any[]) => (mockSelect as any)(...args),
    update: (...args: any[]) => (mockUpdate as any)(...args),
    delete: (...args: any[]) => (mockDeleteFrom as any)(...args),
  };
  dbMock.transaction = (cb: any) => cb(dbMock);
  return { db: dbMock };
});

vi.mock('../db/schema.js', () => ({
  days: { id: 'days.id', tripId: 'days.trip_id', date: 'days.date', dayNumber: 'days.day_number' },
  activityBlocks: {
    id: 'activity_blocks.id',
    dayId: 'activity_blocks.day_id',
    tripId: 'activity_blocks.trip_id',
    position: 'activity_blocks.position',
  },
  expenses: {
    id: 'expenses.id',
    activityBlockId: 'expenses.activity_block_id',
  },
}));

vi.mock('./activity-feed.service.js', () => ({
  logActivityAndBroadcast: vi.fn(() => Promise.resolve(null)),
}));

import { generateDays, calculatePosition, getDaysWithBlocks, createBlock, updateBlock, deleteBlock, moveBlock, reorderBlocks } from './itinerary.service.js';
import { logActivityAndBroadcast } from './activity-feed.service.js';

describe('Itinerary Service', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Re-establish the mock chain implementations after reset
    mockValues.mockImplementation(() => ({ returning: mockReturning }));
    mockInsert.mockImplementation(() => ({ values: mockValues }));
    mockWhere.mockImplementation(() => {
      const result = {
        orderBy: mockOrderBy,
        then: (resolve: any, reject?: any) => mockWhereResult().then(resolve, reject),
      };
      return result;
    });
    mockFrom.mockImplementation(() => ({ where: mockWhere }));
    mockSelect.mockImplementation(() => ({ from: mockFrom }));
    mockSet.mockImplementation(() => ({ where: mockUpdateWhere }));
    mockUpdateWhere.mockImplementation(() => ({ returning: mockUpdateReturning }));
    mockUpdate.mockImplementation(() => ({ set: mockSet }));
    mockDeleteWhere.mockImplementation(() => ({ returning: mockDeleteReturning }));
    mockDeleteFrom.mockImplementation(() => ({ where: mockDeleteWhere }));
  });

  describe('generateDays', () => {
    it('should create correct number of days for a 5-day range', async () => {
      const startDate = new Date('2025-03-01');
      const endDate = new Date('2025-03-05');
      const tripId = 'trip-1';

      const fakeDays = [
        { id: 'd1', tripId, date: '2025-03-01', dayNumber: 1 },
        { id: 'd2', tripId, date: '2025-03-02', dayNumber: 2 },
        { id: 'd3', tripId, date: '2025-03-03', dayNumber: 3 },
        { id: 'd4', tripId, date: '2025-03-04', dayNumber: 4 },
        { id: 'd5', tripId, date: '2025-03-05', dayNumber: 5 },
      ];

      mockReturning.mockResolvedValueOnce(fakeDays);

      const result = await generateDays(tripId, startDate, endDate);

      expect(result).toHaveLength(5);
      expect(mockInsert).toHaveBeenCalledTimes(1);
      expect(mockValues).toHaveBeenCalledWith([
        { tripId, date: '2025-03-01', dayNumber: 1 },
        { tripId, date: '2025-03-02', dayNumber: 2 },
        { tripId, date: '2025-03-03', dayNumber: 3 },
        { tripId, date: '2025-03-04', dayNumber: 4 },
        { tripId, date: '2025-03-05', dayNumber: 5 },
      ]);
    });

    it('should create 1 day when start and end date are the same', async () => {
      const date = new Date('2025-06-15');
      const tripId = 'trip-2';

      const fakeDays = [{ id: 'd1', tripId, date: '2025-06-15', dayNumber: 1 }];
      mockReturning.mockResolvedValueOnce(fakeDays);

      const result = await generateDays(tripId, date, date);

      expect(result).toHaveLength(1);
      expect(mockValues).toHaveBeenCalledWith([
        { tripId, date: '2025-06-15', dayNumber: 1 },
      ]);
    });

    it('should return empty array when startDate is after endDate', async () => {
      const result = await generateDays('trip-3', new Date('2025-03-05'), new Date('2025-03-01'));

      expect(result).toEqual([]);
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  describe('calculatePosition', () => {
    it('should return 1.0 when both before and after are null', () => {
      expect(calculatePosition(null, null)).toBe(1.0);
    });

    it('should return half of after when before is null', () => {
      expect(calculatePosition(null, 2.0)).toBe(1.0);
      expect(calculatePosition(null, 1.0)).toBe(0.5);
    });

    it('should return before + 1.0 when after is null', () => {
      expect(calculatePosition(2.0, null)).toBe(3.0);
      expect(calculatePosition(5.0, null)).toBe(6.0);
    });

    it('should return midpoint when both before and after are provided', () => {
      expect(calculatePosition(1.0, 3.0)).toBe(2.0);
      expect(calculatePosition(1.0, 2.0)).toBe(1.5);
      expect(calculatePosition(2.5, 3.5)).toBe(3.0);
    });
  });

  describe('getDaysWithBlocks', () => {
    it('should return days sorted by dayNumber with blocks sorted by position', async () => {
      const fakeDays = [
        { id: 'd1', tripId: 'trip-1', date: '2025-03-01', dayNumber: 1 },
        { id: 'd2', tripId: 'trip-1', date: '2025-03-02', dayNumber: 2 },
      ];

      const fakeBlocks = [
        { id: 'b1', dayId: 'd1', tripId: 'trip-1', title: 'Breakfast', position: 1.0, category: 'food' },
        { id: 'b2', dayId: 'd1', tripId: 'trip-1', title: 'Museum', position: 2.0, category: 'activity' },
        { id: 'b3', dayId: 'd2', tripId: 'trip-1', title: 'Lunch', position: 1.0, category: 'food' },
      ];

      // First call: select days
      mockOrderBy.mockResolvedValueOnce(fakeDays);
      // Second call: select blocks
      mockOrderBy.mockResolvedValueOnce(fakeBlocks);

      const result = await getDaysWithBlocks('trip-1');

      expect(result).toHaveLength(2);
      expect(result[0].dayNumber).toBe(1);
      expect(result[0].blocks).toHaveLength(2);
      expect(result[0].blocks[0].title).toBe('Breakfast');
      expect(result[0].blocks[1].title).toBe('Museum');
      expect(result[1].dayNumber).toBe(2);
      expect(result[1].blocks).toHaveLength(1);
      expect(result[1].blocks[0].title).toBe('Lunch');
    });

    it('should return days with empty blocks array when no blocks exist', async () => {
      const fakeDays = [
        { id: 'd1', tripId: 'trip-1', date: '2025-03-01', dayNumber: 1 },
      ];

      mockOrderBy.mockResolvedValueOnce(fakeDays);
      mockOrderBy.mockResolvedValueOnce([]);

      const result = await getDaysWithBlocks('trip-1');

      expect(result).toHaveLength(1);
      expect(result[0].blocks).toEqual([]);
    });
  });

  describe('createBlock', () => {
    it('should create a block with position 1.0 when no existing blocks', async () => {
      // Mock: day ownership check succeeds, then select existing blocks → empty
      mockWhereResult.mockResolvedValueOnce([{ id: 'day-1' }]);
      mockOrderBy.mockResolvedValueOnce([]);

      const fakeBlock = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Breakfast',
        category: 'food',
        position: 1.0,
        createdBy: 'user-1',
      };
      mockReturning.mockResolvedValueOnce([fakeBlock]);

      const result = await createBlock('day-1', 'trip-1', {
        title: 'Breakfast',
        category: 'food',
        dayId: 'day-1',
      }, 'user-1');

      expect(result).toEqual(fakeBlock);
      expect(mockInsert).toHaveBeenCalled();
    });

    it('should append block after max position when blocks exist', async () => {
      // Mock: day ownership check succeeds, existing blocks with max position 2.0
      mockWhereResult.mockResolvedValueOnce([{ id: 'day-1' }]);
      mockOrderBy.mockResolvedValueOnce([{ position: 2.0 }, { position: 1.0 }]);

      const fakeBlock = {
        id: 'block-3',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Museum',
        category: 'activity',
        position: 3.0,
        createdBy: 'user-1',
      };
      mockReturning.mockResolvedValueOnce([fakeBlock]);

      const result = await createBlock('day-1', 'trip-1', {
        title: 'Museum',
        category: 'activity',
        dayId: 'day-1',
      }, 'user-1');

      expect(result).toEqual(fakeBlock);
      // Position should be calculatePosition(2.0, null) = 3.0
      expect(result!.position).toBe(3.0);
    });

    it('should return null when day does not belong to trip', async () => {
      mockWhereResult.mockResolvedValueOnce([]);

      const result = await createBlock('foreign-day', 'trip-1', {
        title: 'Cross-trip block',
        category: 'activity',
        dayId: 'foreign-day',
      }, 'user-1');

      expect(result).toBeNull();
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  describe('updateBlock', () => {
    it('should update block fields and return updated block', async () => {
      const fakeUpdated = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Brunch',
        category: 'food',
        position: 1.0,
      };
      mockUpdateReturning.mockResolvedValueOnce([fakeUpdated]);

      const result = await updateBlock('block-1', { title: 'Brunch' });

      expect(result).toEqual(fakeUpdated);
      expect(mockUpdate).toHaveBeenCalled();
      expect(mockSet).toHaveBeenCalled();
    });

    it('should return null when block not found', async () => {
      mockUpdateReturning.mockResolvedValueOnce([]);

      const result = await updateBlock('nonexistent', { title: 'Test' });

      expect(result).toBeNull();
    });

    it('should return existing block when no fields to update', async () => {
      const existing = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Breakfast',
        category: 'food',
        position: 1.0,
      };
      // When input is empty, it calls select().from().where() without orderBy
      mockWhereResult.mockResolvedValueOnce([existing]);

      const result = await updateBlock('block-1', {});

      expect(result).toEqual(existing);
    });
  });

  describe('deleteBlock', () => {
    it('should unlink expenses and delete the block', async () => {
      const fakeBlock = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Breakfast',
        category: 'food',
        position: 1.0,
      };

      // select existing block (no orderBy)
      mockWhereResult.mockResolvedValueOnce([fakeBlock]);
      // update expenses (unlink) — uses mockUpdate chain
      mockUpdateReturning.mockResolvedValueOnce([]);
      // delete block
      mockDeleteReturning.mockResolvedValueOnce([fakeBlock]);

      const result = await deleteBlock('block-1');

      expect(result).toEqual(fakeBlock);
      expect(mockUpdate).toHaveBeenCalled();
    });

    it('should return null when block does not exist', async () => {
      // select returns empty (no orderBy)
      mockWhereResult.mockResolvedValueOnce([]);

      const result = await deleteBlock('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('moveBlock', () => {
    it('should move a block to a new day and position', async () => {
      const existingBlock = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Breakfast',
        category: 'food',
        position: 1.0,
      };

      // 1) select existing block, 2) targetDay ownership check
      mockWhereResult
        .mockResolvedValueOnce([existingBlock])
        .mockResolvedValueOnce([{ id: 'day-2' }]);

      const movedBlock = {
        ...existingBlock,
        dayId: 'day-2',
        position: 2.5,
        updatedAt: new Date(),
      };
      // update().set().where().returning()
      mockUpdateReturning.mockResolvedValueOnce([movedBlock]);

      const result = await moveBlock('block-1', 'day-2', 2.5);

      expect(result).toEqual(movedBlock);
      expect(result!.dayId).toBe('day-2');
      expect(result!.position).toBe(2.5);
      expect(mockUpdate).toHaveBeenCalled();
      expect(mockSet).toHaveBeenCalled();
    });

    it('should return null when block does not exist', async () => {
      // select returns empty
      mockWhereResult.mockResolvedValueOnce([]);

      const result = await moveBlock('nonexistent', 'day-2', 1.0);

      expect(result).toBeNull();
    });

    it('should handle moving block to an empty day (position 1.0)', async () => {
      const existingBlock = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Museum',
        category: 'activity',
        position: 3.0,
      };

      mockWhereResult
        .mockResolvedValueOnce([existingBlock])
        .mockResolvedValueOnce([{ id: 'day-3' }]);

      const movedBlock = {
        ...existingBlock,
        dayId: 'day-3',
        position: 1.0,
        updatedAt: new Date(),
      };
      mockUpdateReturning.mockResolvedValueOnce([movedBlock]);

      const result = await moveBlock('block-1', 'day-3', 1.0);

      expect(result).toEqual(movedBlock);
      expect(result!.dayId).toBe('day-3');
      expect(result!.position).toBe(1.0);
    });

    it('should log the move with resolved day NUMBERS (not day UUIDs) in metadata', async () => {
      const existingBlock = {
        id: 'block-1',
        dayId: 'day-uuid-2',
        tripId: 'trip-1',
        title: 'Museum Visit',
        category: 'activity',
        position: 1.0,
      };

      // 1) select existing block
      // 2) targetDay ownership check
      // 3) day-number lookup (source + target)
      mockWhereResult
        .mockResolvedValueOnce([existingBlock])
        .mockResolvedValueOnce([{ id: 'day-uuid-3' }])
        .mockResolvedValueOnce([
          { id: 'day-uuid-2', dayNumber: 2 },
          { id: 'day-uuid-3', dayNumber: 3 },
        ]);

      const movedBlock = {
        ...existingBlock,
        dayId: 'day-uuid-3',
        position: 2.5,
        updatedAt: new Date(),
      };
      mockUpdateReturning.mockResolvedValueOnce([movedBlock]);

      await moveBlock('block-1', 'day-uuid-3', 2.5, 'user-1');

      // Metadata must carry day NUMBERS so formatDescription renders
      // "... from Day 2 to Day 3" instead of raw UUIDs.
      expect(logActivityAndBroadcast).toHaveBeenCalledWith(
        'trip-1',
        'user-1',
        'moved',
        'activity_block',
        'block-1',
        { title: 'Museum Visit', fromDay: 2, toDay: 3 }
      );
    });

    it('should fall back to day ids in metadata when day-number lookup fails', async () => {
      const existingBlock = {
        id: 'block-1',
        dayId: 'day-uuid-2',
        tripId: 'trip-1',
        title: 'Museum Visit',
        category: 'activity',
        position: 1.0,
      };

      // 1) select existing block succeeds
      // 2) targetDay ownership check succeeds
      // 3) day-number lookup rejects → graceful fallback to ids
      mockWhereResult
        .mockResolvedValueOnce([existingBlock])
        .mockResolvedValueOnce([{ id: 'day-uuid-3' }])
        .mockRejectedValueOnce(new Error('db down'));

      const movedBlock = {
        ...existingBlock,
        dayId: 'day-uuid-3',
        position: 2.5,
        updatedAt: new Date(),
      };
      mockUpdateReturning.mockResolvedValueOnce([movedBlock]);

      // The move itself must still succeed despite the lookup failure.
      const result = await moveBlock('block-1', 'day-uuid-3', 2.5, 'user-1');
      expect(result).toEqual(movedBlock);

      expect(logActivityAndBroadcast).toHaveBeenCalledWith(
        'trip-1',
        'user-1',
        'moved',
        'activity_block',
        'block-1',
        { title: 'Museum Visit', fromDay: 'day-uuid-2', toDay: 'day-uuid-3' }
      );
    });

    it('should return null when target day does not belong to the trip', async () => {
      const existingBlock = {
        id: 'block-1',
        dayId: 'day-1',
        tripId: 'trip-1',
        title: 'Museum',
        category: 'activity',
        position: 1.0,
      };

      mockWhereResult
        .mockResolvedValueOnce([existingBlock])
        .mockResolvedValueOnce([]);

      const result = await moveBlock('block-1', 'foreign-day', 1.0, 'user-1', 'trip-1');

      expect(result).toBeNull();
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('reorderBlocks', () => {
    it('should assign sequential positions to blocks in the given order', async () => {
      const blockIds = ['block-3', 'block-1', 'block-2'];

      // Each update().set().where().returning() call in the loop
      mockUpdateReturning
        .mockResolvedValueOnce([{ id: 'block-3', dayId: 'day-1', position: 1.0 }])
        .mockResolvedValueOnce([{ id: 'block-1', dayId: 'day-1', position: 2.0 }])
        .mockResolvedValueOnce([{ id: 'block-2', dayId: 'day-1', position: 3.0 }]);

      const result = await reorderBlocks('day-1', blockIds);

      expect(result).toHaveLength(3);
      expect(result[0].position).toBe(1.0);
      expect(result[1].position).toBe(2.0);
      expect(result[2].position).toBe(3.0);
    });

    it('should handle reordering a single block', async () => {
      mockUpdateReturning.mockResolvedValueOnce([{ id: 'block-1', dayId: 'day-1', position: 1.0 }]);

      const result = await reorderBlocks('day-1', ['block-1']);

      expect(result).toHaveLength(1);
      expect(result[0].position).toBe(1.0);
    });

    it('should skip blocks that do not belong to the day', async () => {
      // First block updates, second returns empty array (block not in this day)
      mockUpdateReturning
        .mockResolvedValueOnce([{ id: 'block-1', dayId: 'day-1', position: 1.0 }])
        .mockResolvedValueOnce([]);

      const result = await reorderBlocks('day-1', ['block-1', 'block-wrong']);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('block-1');
    });

    it('should produce consistent non-colliding positions for 4 blocks after a move', async () => {
      // Simulates: had 5 blocks, moved block-3 away, now reordering remaining 4
      const blockIds = ['block-1', 'block-2', 'block-4', 'block-5'];

      mockUpdateReturning
        .mockResolvedValueOnce([{ id: 'block-1', dayId: 'day-1', position: 1.0 }])
        .mockResolvedValueOnce([{ id: 'block-2', dayId: 'day-1', position: 2.0 }])
        .mockResolvedValueOnce([{ id: 'block-4', dayId: 'day-1', position: 3.0 }])
        .mockResolvedValueOnce([{ id: 'block-5', dayId: 'day-1', position: 4.0 }]);

      const result = await reorderBlocks('day-1', blockIds);

      expect(result).toHaveLength(4);
      // Verify positions are sequential and never collide
      const positions = result.map((b) => b.position);
      expect(positions).toEqual([1.0, 2.0, 3.0, 4.0]);
      // Verify no duplicates
      const uniquePositions = new Set(positions);
      expect(uniquePositions.size).toBe(positions.length);
    });
  });
});
