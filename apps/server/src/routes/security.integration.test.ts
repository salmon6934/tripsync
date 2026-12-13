import { createServer, Server as HttpServer } from 'node:http';
import request from 'supertest';
import { Express } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { createApp } from '../app.js';
import { db } from '../db/index.js';
import { activityBlocks, users } from '../db/schema.js';
import { signToken } from '../middleware/auth.js';
import { setRedisClient } from '../services/presence.service.js';
import { createTrip, joinTrip } from '../services/trip.service.js';
import { createBlock } from '../services/itinerary.service.js';
import { initializeSocketServer } from '../socket/index.js';
import { setIoInstance } from '../socket/io-instance.js';
import {
  TEST_REDIS_URL,
  assertDatastoresReachable,
  closeDatastores,
  createTestRedisClient,
  resetDatabase,
  resetRedis,
} from '../test-utils/integration.js';

interface TestUser {
  id: string;
  email: string;
  name: string;
  token: string;
}

describe('Phase 1 security & authorization integration tests', () => {
  const redis = createTestRedisClient();
  let app: Express;
  let httpServer: HttpServer;
  let io: SocketIOServer;
  let port: number;
  let clientSockets: ClientSocket[] = [];
  let connected = false;

  async function seedUser(email: string, name: string): Promise<TestUser> {
    const [row] = await db
      .insert(users)
      .values({ email, name, isGuest: false })
      .returning();
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      token: signToken({ userId: row.id, email: row.email }),
    };
  }

  function connectSocket(token: string): Promise<ClientSocket> {
    const socket = ioClient(`http://localhost:${port}`, {
      autoConnect: false,
      auth: { token },
    });
    clientSockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', (err) => reject(new Error(`Socket connect error: ${err.message}`)));
      socket.connect();
    });
  }

  function emitWithAck(socket: ClientSocket, event: string, ...args: any[]): Promise<any> {
    return new Promise((resolve) => {
      socket.emit(event, ...args, (ack: any) => resolve(ack));
    });
  }

  beforeAll(async () => {
    await assertDatastoresReachable();
    await redis.connect();
    setRedisClient(redis);

    app = createApp();
    httpServer = createServer(app);
    io = initializeSocketServer(httpServer, TEST_REDIS_URL);
    setIoInstance(io);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, () => {
        const addr = httpServer.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });

    connected = true;
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis(redis);
  });

  afterAll(async () => {
    for (const s of clientSockets) {
      if (s.connected) s.disconnect();
    }
    clientSockets = [];

    if (connected) {
      io.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await resetRedis(redis);
      await closeDatastores();
    }
    redis.disconnect();
  });

  describe('Health probes, rate limiting, and malformed JSON (Tasks 1.1 & 1.4)', () => {
    it('exempts /api/health/ready from apiRateLimiter beyond 120 req/min while throttling /api/trips', async () => {
      // /api/health/ready is mounted before apiRateLimiter
      for (let i = 0; i < 125; i++) {
        const res = await request(app)
          .get('/api/health/ready')
          .set('X-Forwarded-For', '198.51.100.10');
        expect(res.status).toBe(200);
        expect(res.body.ready).toBe(true);
      }

      // /api/trips is under apiRateLimiter (max 120) and trust proxy respects X-Forwarded-For
      const owner = await seedUser('ratelimit@example.com', 'Rate Limit');
      for (let i = 0; i < 120; i++) {
        const res = await request(app)
          .get('/api/trips')
          .set('X-Forwarded-For', '198.51.100.20')
          .set('Authorization', `Bearer ${owner.token}`);
        expect(res.status).toBe(200);
      }

      const throttled = await request(app)
        .get('/api/trips')
        .set('X-Forwarded-For', '198.51.100.20')
        .set('Authorization', `Bearer ${owner.token}`);
      expect(throttled.status).toBe(429);
      expect(throttled.body.code).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('returns 400 VALIDATION_ERROR on malformed JSON without leaking stack traces', async () => {
      const owner = await seedUser('json@example.com', 'Json User');
      const res = await request(app)
        .post('/api/trips')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Content-Type', 'application/json')
        .send('{"title": ');

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('SyntaxError');
    });
  });

  describe('Socket.io room membership, RBAC, and immediate member eviction (Task 1.1)', () => {
    it('rejects non-member join:trip, rejects viewer edits, and blocks evicted members immediately', async () => {
      const owner = await seedUser('owner-sock@example.com', 'Owner');
      const editor = await seedUser('editor-sock@example.com', 'Editor');
      const viewer = await seedUser('viewer-sock@example.com', 'Viewer');
      const outsider = await seedUser('outsider-sock@example.com', 'Outsider');

      const trip = await createTrip(owner.id, {
        title: 'Tokyo Trip',
        destination: 'Tokyo',
        startDate: new Date('2026-06-01T00:00:00Z'),
        endDate: new Date('2026-06-02T00:00:00Z'),
      });
      await joinTrip(editor.id, trip.inviteCode);
      await joinTrip(viewer.id, trip.inviteCode);

      // Promote viewer -> viewer explicitly
      await request(app)
        .put(`/api/trips/${trip.id}/members/${viewer.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ role: 'viewer' })
        .expect(200);

      const { body: daysBody } = await request(app)
        .get(`/api/trips/${trip.id}/days`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const dayId = daysBody.days[0].id as string;

      // 1. Outsider cannot join trip room
      const outsiderSock = await connectSocket(outsider.token);
      const outsiderJoin = await emitWithAck(outsiderSock, 'join:trip', trip.id);
      expect(outsiderJoin.error).toBe('TRIP_PERMISSION_DENIED');

      // 2. Invalid UUID rejected cleanly
      const invalidJoin = await emitWithAck(outsiderSock, 'join:trip', 'not-a-uuid');
      expect(invalidJoin.error).toBe('VALIDATION_ERROR');

      // 3. Viewer can join room, but cannot mutate blocks or create polls
      const viewerSock = await connectSocket(viewer.token);
      const viewerJoin = await emitWithAck(viewerSock, 'join:trip', trip.id);
      expect(viewerJoin.ok).toBe(true);
      expect(viewerJoin.role).toBe('viewer');

      const viewerCreate = await emitWithAck(viewerSock, 'block:create', {
        dayId,
        title: 'Unauthorized viewer block',
        category: 'activity',
      });
      expect(viewerCreate.error).toBe('TRIP_PERMISSION_DENIED');

      await request(app)
        .post(`/api/trips/${trip.id}/votes`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({
          question: 'Viewer poll?',
          options: [{ title: 'A' }, { title: 'B' }],
        })
        .expect(403);

      // 4. Editor can create block, but after owner removes editor, socket is evicted and future mutations fail
      const editorSock = await connectSocket(editor.token);
      const editorJoin = await emitWithAck(editorSock, 'join:trip', trip.id);
      expect(editorJoin.ok).toBe(true);

      const allowedCreate = await emitWithAck(editorSock, 'block:create', {
        dayId,
        title: 'Legit Sushi Dinner',
        category: 'food',
      });
      expect(allowedCreate.ok).toBe(true);

      const evictedNotice = new Promise<any>((resolve) => {
        editorSock.once('trip:error', (payload) => resolve(payload));
      });

      await request(app)
        .delete(`/api/trips/${trip.id}/members/${editor.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);

      const notice = await evictedNotice;
      expect(notice.error).toBe('TRIP_PERMISSION_DENIED');

      const postEvictionCreate = await emitWithAck(editorSock, 'block:create', {
        dayId,
        title: 'After Eviction Attempt',
        category: 'activity',
      });
      expect(['NOT_IN_TRIP', 'TRIP_PERMISSION_DENIED']).toContain(postEvictionCreate.error);
    });
  });

  describe('/api/votes/:id/* membership & role authorization (Task 1.2)', () => {
    it('enforces trip membership on vote cast/tallies/resolve/add-to-itinerary/delete', async () => {
      const owner = await seedUser('owner-vote@example.com', 'Owner');
      const editor = await seedUser('editor-vote@example.com', 'Editor');
      const viewer = await seedUser('viewer-vote@example.com', 'Viewer');
      const outsider = await seedUser('outsider-vote@example.com', 'Outsider');

      const tripA = await createTrip(owner.id, {
        title: 'Trip A',
        destination: 'Paris',
        startDate: new Date('2026-07-01T00:00:00Z'),
        endDate: new Date('2026-07-02T00:00:00Z'),
      });
      const tripB = await createTrip(outsider.id, {
        title: 'Trip B',
        destination: 'Rome',
        startDate: new Date('2026-07-05T00:00:00Z'),
        endDate: new Date('2026-07-06T00:00:00Z'),
      });

      await joinTrip(editor.id, tripA.inviteCode);
      await joinTrip(viewer.id, tripA.inviteCode);
      await request(app)
        .put(`/api/trips/${tripA.id}/members/${viewer.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ role: 'viewer' })
        .expect(200);

      const { body: daysABody } = await request(app)
        .get(`/api/trips/${tripA.id}/days`)
        .set('Authorization', `Bearer ${owner.token}`)
        .expect(200);
      const dayAId = daysABody.days[0].id as string;

      const { body: daysBBody } = await request(app)
        .get(`/api/trips/${tripB.id}/days`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(200);
      const dayBId = daysBBody.days[0].id as string;

      // Editor creates a poll in Trip A
      const { body: pollBody } = await request(app)
        .post(`/api/trips/${tripA.id}/votes`)
        .set('Authorization', `Bearer ${editor.token}`)
        .send({
          question: 'Louvre or Orsay?',
          options: [{ title: 'Louvre' }, { title: 'Orsay' }],
        })
        .expect(201);
      const voteId = pollBody.vote.id as string;
      const opt1Id = pollBody.options[0].id as string;

      // Outsider cannot vote, read tallies, resolve, add-to-itinerary, or delete via /api/votes/:id/*
      await request(app)
        .post(`/api/votes/${voteId}/respond`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ optionId: opt1Id })
        .expect(403);

      await request(app)
        .get(`/api/votes/${voteId}/tallies`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(403);

      await request(app)
        .put(`/api/votes/${voteId}/resolve`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .send({ winningOptionId: opt1Id })
        .expect(403);

      await request(app)
        .delete(`/api/trips/${tripB.id}/votes/${voteId}`)
        .set('Authorization', `Bearer ${outsider.token}`)
        .expect(404);

      // Viewer CAN vote & read tallies, CANNOT resolve another member's poll or add-to-itinerary
      await request(app)
        .post(`/api/votes/${voteId}/respond`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ optionId: opt1Id })
        .expect(201);

      await request(app)
        .get(`/api/votes/${voteId}/tallies`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .expect(200);

      await request(app)
        .put(`/api/votes/${voteId}/resolve`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ winningOptionId: opt1Id })
        .expect(403);

      // Owner can resolve even though editor created it
      await request(app)
        .put(`/api/votes/${voteId}/resolve`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ winningOptionId: opt1Id })
        .expect(200);

      // Viewer cannot add resolved winner to itinerary
      await request(app)
        .post(`/api/votes/${voteId}/add-to-itinerary`)
        .set('Authorization', `Bearer ${viewer.token}`)
        .send({ dayId: dayAId })
        .expect(403);

      // Editor cannot push winning option into Trip B's dayId
      await request(app)
        .post(`/api/votes/${voteId}/add-to-itinerary`)
        .set('Authorization', `Bearer ${editor.token}`)
        .send({ dayId: dayBId })
        .expect(404);

      // Editor CAN push winning option into Trip A's dayId
      await request(app)
        .post(`/api/votes/${voteId}/add-to-itinerary`)
        .set('Authorization', `Bearer ${editor.token}`)
        .send({ dayId: dayAId })
        .expect(201);
    });
  });

  describe('Cross-trip IDOR scoping & UUID param validation (Task 1.3)', () => {
    it('blocks cross-trip block/expense/settlement IDORs and returns 400 on malformed UUID params', async () => {
      const userA = await seedUser('alice-idor@example.com', 'Alice');
      const userB = await seedUser('bob-idor@example.com', 'Bob');
      const stranger = await seedUser('stranger-idor@example.com', 'Stranger');

      const tripA = await createTrip(userA.id, {
        title: 'Trip A',
        destination: 'Goa',
        startDate: new Date('2026-08-01T00:00:00Z'),
        endDate: new Date('2026-08-02T00:00:00Z'),
      });
      const tripB = await createTrip(userB.id, {
        title: 'Trip B',
        destination: 'Kerala',
        startDate: new Date('2026-08-10T00:00:00Z'),
        endDate: new Date('2026-08-11T00:00:00Z'),
      });

      const { body: daysABody } = await request(app)
        .get(`/api/trips/${tripA.id}/days`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(200);
      const dayAId = daysABody.days[0].id as string;

      const { body: daysBBody } = await request(app)
        .get(`/api/trips/${tripB.id}/days`)
        .set('Authorization', `Bearer ${userB.token}`)
        .expect(200);
      const dayBId = daysBBody.days[0].id as string;

      const blockA = await createBlock(
        dayAId,
        tripA.id,
        { dayId: dayAId, title: 'Alice Beach Walk', category: 'activity' },
        userA.id
      );
      const blockB = await createBlock(
        dayBId,
        tripB.id,
        { dayId: dayBId, title: 'Bob Backwaters', category: 'activity' },
        userB.id
      );
      expect(blockA).not.toBeNull();
      expect(blockB).not.toBeNull();

      // Malformed UUID params yield 400 VALIDATION_ERROR instead of 500
      await request(app)
        .get('/api/trips/not-a-uuid')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(400);

      await request(app)
        .put(`/api/trips/${tripA.id}/blocks/not-a-uuid`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'Bad' })
        .expect(400);

      await request(app)
        .get('/api/votes/not-a-uuid/tallies')
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(400);

      // Cross-trip IDORs: User A operating against Trip A URL with Trip B IDs must fail
      await request(app)
        .post(`/api/trips/${tripA.id}/blocks`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ dayId: dayBId, title: 'Injected into Trip B', category: 'activity' })
        .expect(404);

      await request(app)
        .put(`/api/trips/${tripA.id}/blocks/${blockB!.id}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'Hacked Bob Block' })
        .expect(404);

      await request(app)
        .put(`/api/trips/${tripA.id}/blocks/move`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ blockId: blockA!.id, targetDayId: dayBId, targetPosition: 1 })
        .expect(404);

      await request(app)
        .put(`/api/trips/${tripA.id}/blocks/move`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ blockId: blockB!.id, targetDayId: dayAId, targetPosition: 1 })
        .expect(404);

      await request(app)
        .put(`/api/trips/${tripA.id}/blocks/reorder`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ dayId: dayBId, blockIds: [blockB!.id] })
        .expect(404);

      await request(app)
        .delete(`/api/trips/${tripA.id}/blocks/${blockB!.id}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .expect(404);

      // Cross-trip activityBlockId on expense creation is rejected
      await request(app)
        .post(`/api/trips/${tripA.id}/expenses`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({
          title: 'Sneaky link',
          amountMinor: 5000,
          currency: 'INR',
          paidBy: userA.id,
          splitType: 'equal',
          activityBlockId: blockB!.id,
        })
        .expect(404);

      // Settlement involving non-member of Trip A is rejected
      await request(app)
        .post(`/api/trips/${tripA.id}/settlements`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({
          fromUserId: userA.id,
          toUserId: stranger.id,
          amountMinor: 1000,
        })
        .expect(400);

      // Confirm Bob's block is completely untouched in DB
      const [persistedB] = await db
        .select()
        .from(activityBlocks)
        .where(eq(activityBlocks.id, blockB!.id));
      expect(persistedB.title).toBe('Bob Backwaters');
      expect(persistedB.tripId).toBe(tripB.id);
    });
  });
});
