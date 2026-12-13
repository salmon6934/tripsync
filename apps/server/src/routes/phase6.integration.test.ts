import request from 'supertest';
import { Express } from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { expenses } from '../db/schema.js';
import { setRedisClient } from '../services/presence.service.js';
import {
  assertDatastoresReachable,
  closeDatastores,
  createTestRedisClient,
  resetDatabase,
  resetRedis,
} from '../test-utils/integration.js';

describe('Phase 6 Task 6.1: Auth, RBAC & Expense ledger real-DB integration tests', () => {
  const redis = createTestRedisClient();
  let app: Express;
  let connected = false;

  beforeAll(async () => {
    await assertDatastoresReachable();
    await redis.connect();
    setRedisClient(redis);
    app = createApp();
    connected = true;
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis(redis);
  });

  afterAll(async () => {
    if (connected) {
      await resetRedis(redis);
      await closeDatastores();
    }
    redis.disconnect();
  });

  it('handles signup, duplicate email 409, invalid password 401, expired/tampered JWTs 401, and /me', async () => {
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'alice.auth@example.com',
        password: 'Password123!',
        name: 'Alice',
      })
      .expect(201);

    const token = signup.body.token as string;
    expect(signup.body.user.email).toBe('alice.auth@example.com');
    expect(signup.body.user.isGuest).toBe(false);

    // Duplicate email -> 409
    await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'alice.auth@example.com',
        password: 'Password123!',
        name: 'Alice 2',
      })
      .expect(409);

    // Wrong password -> 401
    await request(app)
      .post('/api/auth/login')
      .send({
        email: 'alice.auth@example.com',
        password: 'WrongPassword!',
      })
      .expect(401);

    // Valid token -> /api/auth/me 200
    const me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(me.body.user.email).toBe('alice.auth@example.com');

    // Expired JWT -> 401
    const expired = jwt.sign(
      { userId: signup.body.user.id, email: 'alice.auth@example.com' },
      env.JWT_SECRET,
      { expiresIn: '-10s' }
    );
    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${expired}`)
      .expect(401);

    // Tampered JWT -> 401
    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}tamper`)
      .expect(401);
  });

  it('enforces multi-payer, percentage/custom splits, soft-delete exclusion, partial settlements & zero-sum <= N-1 invariants', async () => {
    const aliceRes = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'alice.exp@example.com', password: 'Password123!', name: 'Alice' })
      .expect(201);
    const bobRes = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'bob.exp@example.com', password: 'Password123!', name: 'Bob' })
      .expect(201);
    const charlieRes = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'charlie.exp@example.com', password: 'Password123!', name: 'Charlie' })
      .expect(201);

    const alice = aliceRes.body.user;
    const aliceToken = aliceRes.body.token as string;
    const bob = bobRes.body.user;
    const bobToken = bobRes.body.token as string;
    const charlie = charlieRes.body.user;
    const charlieToken = charlieRes.body.token as string;

    const tripRes = await request(app)
      .post('/api/trips')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        title: 'Expense Invariant Trip',
        destination: 'Goa',
        startDate: '2026-09-10',
        endDate: '2026-09-12',
        currency: 'INR',
      })
      .expect(201);
    const trip = tripRes.body.trip;

    await request(app)
      .post('/api/trips/join')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ inviteCode: trip.inviteCode })
      .expect(200);
    await request(app)
      .post('/api/trips/join')
      .set('Authorization', `Bearer ${charlieToken}`)
      .send({ inviteCode: trip.inviteCode })
      .expect(200);

    // 1. Multi-payer percentage split: 10000 total; Alice paid 7000, Bob paid 3000; owed 50/30/20% -> 5000/3000/2000
    // Net after #1: Alice +2000, Bob 0, Charlie -2000
    await request(app)
      .post(`/api/trips/${trip.id}/expenses`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        title: 'Hotel Deposit',
        amountMinor: 10000,
        paidBy: alice.id,
        payers: [
          { userId: alice.id, paidMinor: 7000 },
          { userId: bob.id, paidMinor: 3000 },
        ],
        splitType: 'percentage',
        percentageSplits: [
          { userId: alice.id, percentage: 50 },
          { userId: bob.id, percentage: 30 },
          { userId: charlie.id, percentage: 20 },
        ],
      })
      .expect(201);

    // 2. Custom split: 3001 total; Charlie paid 3001; owed 1001/1000/1000
    // Net after #2: Alice +999, Bob -1000, Charlie +1
    await request(app)
      .post(`/api/trips/${trip.id}/expenses`)
      .set('Authorization', `Bearer ${charlieToken}`)
      .send({
        title: 'Taxi',
        amountMinor: 3001,
        paidBy: charlie.id,
        splitType: 'custom',
        customSplits: [
          { userId: alice.id, owedMinor: 1001 },
          { userId: bob.id, owedMinor: 1000 },
          { userId: charlie.id, owedMinor: 1000 },
        ],
      })
      .expect(201);

    // 3. Soft-deleted expense must be excluded from totals and balances
    const deletedExp = await request(app)
      .post(`/api/trips/${trip.id}/expenses`)
      .set('Authorization', `Bearer ${bobToken}`)
      .send({
        title: 'Mistake Entry',
        amountMinor: 50000,
        paidBy: bob.id,
        splitType: 'equal',
      })
      .expect(201);
    await request(app)
      .delete(`/api/trips/${trip.id}/expenses/${deletedExp.body.expense.id}`)
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(200);

    const [deletedRow] = await db
      .select()
      .from(expenses)
      .where(eq(expenses.id, deletedExp.body.expense.id));
    expect(deletedRow.deletedAt).not.toBeNull();

    const bal1 = await request(app)
      .get(`/api/trips/${trip.id}/balances`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);

    expect(bal1.body.summary.totalMinor).toBe(13001);
    const balancesMap1 = new Map<string, number>(
      bal1.body.summary.memberBalances.map((b: any) => [b.userId, b.balanceMinor])
    );
    expect(balancesMap1.get(alice.id)).toBe(999);
    expect(balancesMap1.get(bob.id)).toBe(-1000);
    expect(balancesMap1.get(charlie.id)).toBe(1);

    const sum1 = bal1.body.summary.memberBalances.reduce(
      (acc: number, b: any) => acc + b.balanceMinor,
      0
    );
    expect(sum1).toBe(0);
    expect(bal1.body.summary.settlements.length).toBeLessThanOrEqual(2);

    // 4. Partial settlement: Bob pays Alice 500 -> Alice +499, Bob -500, Charlie +1
    await request(app)
      .post(`/api/trips/${trip.id}/settlements`)
      .set('Authorization', `Bearer ${bobToken}`)
      .send({
        fromUserId: bob.id,
        toUserId: alice.id,
        amountMinor: 500,
        note: 'Partial UPI',
      })
      .expect(201);

    const bal2 = await request(app)
      .get(`/api/trips/${trip.id}/balances`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);

    const balancesMap2 = new Map<string, number>(
      bal2.body.summary.memberBalances.map((b: any) => [b.userId, b.balanceMinor])
    );
    expect(balancesMap2.get(alice.id)).toBe(499);
    expect(balancesMap2.get(bob.id)).toBe(-500);
    expect(balancesMap2.get(charlie.id)).toBe(1);
    expect(
      bal2.body.summary.memberBalances.reduce((acc: number, b: any) => acc + b.balanceMinor, 0)
    ).toBe(0);
    expect(bal2.body.summary.settlements.length).toBeLessThanOrEqual(2);
  });
});
