import { performance } from 'node:perf_hooks';
import { eq, sql } from 'drizzle-orm';
import { db, client, setQueryHook } from '../db/index.js';
import {
  users,
  trips,
  tripMembers,
  days,
  activityBlocks,
  expenses,
  expenseSplits,
  votes,
  voteOptions,
  voteResponses,
  activityLog,
} from '../db/schema.js';
import { getDaysWithBlocks } from '../services/itinerary.service.js';
import { getExpenses, getTripSummary } from '../services/expense.service.js';
import { listPolls } from '../services/voting.service.js';
import { getActivityFeed } from '../services/activity-feed.service.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function measure(name: string, fn: () => Promise<unknown>, iterations = 20) {
  // Warmup
  for (let i = 0; i < 3; i++) await fn();

  let queryCount = 0;
  setQueryHook(() => {
    queryCount++;
  });
  await fn();
  setQueryHook(null);

  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);

  const p50 = percentile(times, 50).toFixed(2);
  const p95 = percentile(times, 95).toFixed(2);
  console.log(`${name.padEnd(28)} | queries: ${String(queryCount).padStart(3)} | p50: ${p50} ms | p95: ${p95} ms`);
}

async function seedBenchData() {
  const tag = `bench-${Date.now()}`;
  const seededUsers = await db
    .insert(users)
    .values(
      Array.from({ length: 6 }, (_, i) => ({
        email: `${tag}-u${i}@bench.local`,
        name: `Bench User ${i}`,
        isGuest: false,
      }))
    )
    .returning();

  const owner = seededUsers[0];
  const [trip] = await db
    .insert(trips)
    .values({
      title: 'Benchmark Heavy Trip',
      destination: 'Tokyo',
      startDate: '2026-06-01',
      endDate: '2026-06-10',
      createdBy: owner.id,
      inviteCode: `${tag}-inv`,
      currency: 'INR',
    })
    .returning();

  await db.insert(tripMembers).values(
    seededUsers.map((u, idx) => ({
      tripId: trip.id,
      userId: u.id,
      role: idx === 0 ? ('owner' as const) : ('editor' as const),
    }))
  );

  const createdDays = await db
    .insert(days)
    .values(
      Array.from({ length: 10 }, (_, i) => ({
        tripId: trip.id,
        date: `2026-06-${String(i + 1).padStart(2, '0')}`,
        dayNumber: i + 1,
      }))
    )
    .returning();

  // 100 activity blocks (10 per day)
  await db.insert(activityBlocks).values(
    Array.from({ length: 100 }, (_, i) => ({
      dayId: createdDays[i % 10].id,
      tripId: trip.id,
      title: `Activity ${i + 1}`,
      category: 'activity' as const,
      position: Math.floor(i / 10) + 1.0,
      createdBy: owner.id,
    }))
  );

  // 100 multi-split expenses (6 splits each = 600 split rows)
  const createdExpenses = await db
    .insert(expenses)
    .values(
      Array.from({ length: 100 }, (_, i) => ({
        tripId: trip.id,
        title: `Expense ${i + 1}`,
        amountMinor: 6000,
        currency: 'INR',
        paidBy: seededUsers[i % 6].id,
        splitType: 'equal' as const,
      }))
    )
    .returning();

  const splitRows: { expenseId: string; userId: string; owedMinor: number; paidMinor: number }[] = [];
  for (let i = 0; i < createdExpenses.length; i++) {
    const exp = createdExpenses[i];
    const payerId = seededUsers[i % 6].id;
    for (const u of seededUsers) {
      splitRows.push({
        expenseId: exp.id,
        userId: u.id,
        owedMinor: 1000,
        paidMinor: u.id === payerId ? 6000 : 0,
      });
    }
  }
  await db.insert(expenseSplits).values(splitRows);

  // 20 polls with 3 options and 4 responses each
  const createdVotes = await db
    .insert(votes)
    .values(
      Array.from({ length: 20 }, (_, i) => ({
        tripId: trip.id,
        question: `Poll ${i + 1}?`,
        createdBy: owner.id,
      }))
    )
    .returning();

  for (const v of createdVotes) {
    const opts = await db
      .insert(voteOptions)
      .values([
        { voteId: v.id, title: 'Option A' },
        { voteId: v.id, title: 'Option B' },
        { voteId: v.id, title: 'Option C' },
      ])
      .returning();

    await db.insert(voteResponses).values(
      seededUsers.slice(0, 4).map((u, idx) => ({
        voteId: v.id,
        optionId: opts[idx % 3].id,
        userId: u.id,
      }))
    );
  }

  // 200 activity log entries
  await db.insert(activityLog).values(
    Array.from({ length: 200 }, (_, i) => ({
      tripId: trip.id,
      userId: seededUsers[i % 6].id,
      action: 'created',
      entityType: 'activity_block',
      entityId: trip.id,
      metadata: { title: `Log ${i + 1}` },
    }))
  );

  return { tripId: trip.id, userId: owner.id, userIds: seededUsers.map((u) => u.id) };
}

async function cleanupBenchData(tripId: string, userIds: string[]) {
  await db.delete(trips).where(eq(trips.id, tripId));
  for (const uid of userIds) {
    await db.delete(users).where(eq(users.id, uid));
  }
}

async function main() {
  const { tripId, userId, userIds } = await seedBenchData();
  try {
    console.log(`\nTripSync Benchmark (6 members, 10 days, 100 blocks, 100 expenses, 20 polls, 200 logs)`);
    console.log('─'.repeat(72));
    await measure('getDaysWithBlocks', () => getDaysWithBlocks(tripId));
    await measure('getExpenses(limit=20)', () => getExpenses(tripId, 20));
    await measure('getTripSummary(balances)', () => getTripSummary(tripId));
    await measure('listPolls', () => listPolls(tripId, userId));
    await measure('getActivityFeed(limit=20)', () => getActivityFeed(tripId, 20, 0, null));

    const explainRows = await db.execute(
      sql`EXPLAIN ANALYZE SELECT es.user_id, SUM(es.paid_minor - es.owed_minor) FROM expense_splits es INNER JOIN expenses e ON e.id = es.expense_id WHERE e.trip_id = ${tripId} AND e.deleted_at IS NULL GROUP BY es.user_id`
    );
    console.log('\nEXPLAIN ANALYZE (SQL balance aggregation):');
    for (const r of explainRows) {
      console.log(' ', Object.values(r)[0]);
    }
  } finally {
    await cleanupBenchData(tripId, userIds);
    await client.end({ timeout: 3 });
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
