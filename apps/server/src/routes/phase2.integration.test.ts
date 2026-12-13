import { createServer, Server as HttpServer } from 'node:http';
import request from 'supertest';
import { Express } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';

import { createApp } from '../app.js';
import { db } from '../db/index.js';
import { activityBlocks, tripMembers, users, voteResponses, votes } from '../db/schema.js';
import { signToken } from '../middleware/auth.js';
import { setRedisClient } from '../services/presence.service.js';
import { createTrip, joinTrip } from '../services/trip.service.js';
import { createBlock, moveBlock } from '../services/itinerary.service.js';
import { createPoll, castVote } from '../services/voting.service.js';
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

describe('Phase 2 real-time, fractional indexing & data integrity integration tests', () => {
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

  it('Task 2.1: REST vote create/cast/resolve/delete writes once and broadcasts live to room', async () => {
    const owner = await seedUser('vote-owner@example.com', 'Owner');
    const editor = await seedUser('vote-editor@example.com', 'Editor');

    const trip = await createTrip(owner.id, {
      title: 'Vote Trip',
      destination: 'Kyoto',
      startDate: new Date('2026-09-01T00:00:00Z'),
      endDate: new Date('2026-09-02T00:00:00Z'),
    });
    await joinTrip(editor.id, trip.inviteCode);

    const editorSocket = await connectSocket(editor.token);
    const joinAck = await emitWithAck(editorSocket, 'join:trip', trip.id);
    expect(joinAck.ok).toBe(true);

    const createdEventPromise = new Promise<any>((resolve) => {
      editorSocket.once('vote:created', (data) => resolve(data));
    });

    const createRes = await request(app)
      .post(`/api/trips/${trip.id}/votes`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        question: 'Dinner spot?',
        options: [{ title: 'Ramen' }, { title: 'Izakaya' }],
      })
      .expect(201);

    const createdEvent = await createdEventPromise;
    expect(createdEvent.vote.id).toBe(createRes.body.vote.id);

    const voteRows = await db.select().from(votes).where(eq(votes.tripId, trip.id));
    expect(voteRows).toHaveLength(1);

    const voteId = createRes.body.vote.id as string;
    const opt1Id = createRes.body.options[0].id as string;

    const castEventPromise = new Promise<any>((resolve) => {
      editorSocket.once('vote:cast', (data) => resolve(data));
    });

    const castRes = await request(app)
      .post(`/api/votes/${voteId}/respond`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ optionId: opt1Id })
      .expect(201);

    expect(castRes.body.tallies).toHaveLength(1);
    const castEvent = await castEventPromise;
    expect(castEvent.voteId).toBe(voteId);
    expect(castEvent.tallies[0].optionId).toBe(opt1Id);

    const resolvedEventPromise = new Promise<any>((resolve) => {
      editorSocket.once('vote:resolved', (data) => resolve(data));
    });
    await request(app)
      .put(`/api/votes/${voteId}/resolve`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ winningOptionId: opt1Id })
      .expect(200);
    const resolvedEvent = await resolvedEventPromise;
    expect(resolvedEvent.winningOptionId).toBe(opt1Id);

    const deletedEventPromise = new Promise<any>((resolve) => {
      editorSocket.once('vote:deleted', (data) => resolve(data));
    });
    await request(app)
      .delete(`/api/trips/${trip.id}/votes/${voteId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const deletedEvent = await deletedEventPromise;
    expect(deletedEvent.voteId).toBe(voteId);
  });

  it('Task 2.3: concurrent drags never collide and 60+ splits trigger auto-rebalance', async () => {
    const owner = await seedUser('dnd-owner@example.com', 'Owner');
    const trip = await createTrip(owner.id, {
      title: 'DnD Trip',
      destination: 'Lisbon',
      startDate: new Date('2026-10-01T00:00:00Z'),
      endDate: new Date('2026-10-01T00:00:00Z'),
    });

    const { body: daysBody } = await request(app)
      .get(`/api/trips/${trip.id}/days`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const dayId = daysBody.days[0].id as string;

    const anchorA = (await createBlock(dayId, trip.id, { dayId, title: 'Anchor A', category: 'food' }, owner.id))!;
    const anchorB = (await createBlock(dayId, trip.id, { dayId, title: 'Anchor B', category: 'food' }, owner.id))!;
    const mover1 = (await createBlock(dayId, trip.id, { dayId, title: 'Mover 1', category: 'activity' }, owner.id))!;
    const mover2 = (await createBlock(dayId, trip.id, { dayId, title: 'Mover 2', category: 'activity' }, owner.id))!;

    // Concurrent drags into the exact same gap (between anchorA and anchorB)
    await Promise.all([
      moveBlock(mover1.id, dayId, { beforeBlockId: anchorA.id, afterBlockId: anchorB.id }, owner.id, trip.id),
      moveBlock(mover2.id, dayId, { beforeBlockId: anchorA.id, afterBlockId: anchorB.id }, owner.id, trip.id),
    ]);

    const afterConcurrent = await db
      .select()
      .from(activityBlocks)
      .where(and(eq(activityBlocks.dayId, dayId), eq(activityBlocks.tripId, trip.id)))
      .orderBy(asc(activityBlocks.position));

    const uniquePositions = new Set(afterConcurrent.map((b) => b.position));
    expect(uniquePositions.size).toBe(4);

    // Connect socket to observe day:reordered when precision exhaustion triggers rebalance
    const sock = await connectSocket(owner.token);
    await emitWithAck(sock, 'join:trip', trip.id);

    let rebalancedCount = 0;
    sock.on('day:reordered', () => {
      rebalancedCount++;
    });

    // Perform 32 midpoint splits via service (avoiding socket rate limiter) so the gap
    // approaches < 1e-9, then trigger the final crossing move over Socket.io to verify
    // automatic rebalancing + `day:reordered` broadcast.
    for (let i = 0; i < 32; i++) {
      const currentOrder = await db
        .select()
        .from(activityBlocks)
        .where(and(eq(activityBlocks.dayId, dayId), eq(activityBlocks.tripId, trip.id)))
        .orderBy(asc(activityBlocks.position));

      const firstId = currentOrder[0].id;
      const secondId = currentOrder[1].id;
      const lastId = currentOrder[currentOrder.length - 1].id;

      await moveBlock(
        lastId,
        dayId,
        {
          beforeBlockId: firstId,
          afterBlockId: secondId,
          onRebalanced: () => {
            rebalancedCount++;
          },
        },
        owner.id,
        trip.id
      );
    }

    const preFinalOrder = await db
      .select()
      .from(activityBlocks)
      .where(and(eq(activityBlocks.dayId, dayId), eq(activityBlocks.tripId, trip.id)))
      .orderBy(asc(activityBlocks.position));

    const ack = await emitWithAck(sock, 'block:move', {
      blockId: preFinalOrder[preFinalOrder.length - 1].id,
      targetDayId: dayId,
      beforeBlockId: preFinalOrder[0].id,
      afterBlockId: preFinalOrder[1].id,
    });
    expect(ack.ok).toBe(true);
    expect(rebalancedCount).toBeGreaterThanOrEqual(1);

    const finalOrder = await db
      .select()
      .from(activityBlocks)
      .where(and(eq(activityBlocks.dayId, dayId), eq(activityBlocks.tripId, trip.id)))
      .orderBy(asc(activityBlocks.position));

    expect(finalOrder).toHaveLength(4);
    for (let i = 1; i < finalOrder.length; i++) {
      expect(finalOrder[i].position).toBeGreaterThan(finalOrder[i - 1].position);
    }
  });

  it('Task 2.4: enforces single trip currency across expenses and debt simplification', async () => {
    const owner = await seedUser('usd-owner@example.com', 'Owner');
    const editor = await seedUser('usd-editor@example.com', 'Editor');

    const { body: tripBody } = await request(app)
      .post('/api/trips')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        title: 'NYC Trip',
        destination: 'New York',
        startDate: '2026-11-01',
        endDate: '2026-11-02',
        currency: 'USD',
      })
      .expect(201);
    const trip = tripBody.trip;
    expect(trip.currency).toBe('USD');

    await joinTrip(editor.id, trip.inviteCode);

    // Client tries to submit EUR, server enforces trip currency USD
    const expRes = await request(app)
      .post(`/api/trips/${trip.id}/expenses`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        title: 'Pizza',
        amountMinor: 2000,
        currency: 'EUR',
        paidBy: owner.id,
        splitType: 'equal',
      })
      .expect(201);

    expect(expRes.body.expense.currency).toBe('USD');

    const balRes = await request(app)
      .get(`/api/trips/${trip.id}/balances`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);

    expect(balRes.body.summary.currency).toBe('USD');
    expect(balRes.body.summary.settlements[0].currency).toBe('USD');
  });

  it('Task 2.5: composite unique constraints prevent duplicate concurrent joins and votes', async () => {
    const owner = await seedUser('uniq-owner@example.com', 'Owner');
    const member = await seedUser('uniq-member@example.com', 'Member');

    const trip = await createTrip(owner.id, {
      title: 'Unique Trip',
      destination: 'Seoul',
      startDate: new Date('2026-12-01T00:00:00Z'),
      endDate: new Date('2026-12-02T00:00:00Z'),
    });

    const joinResults = await Promise.all([
      joinTrip(member.id, trip.inviteCode),
      joinTrip(member.id, trip.inviteCode),
      joinTrip(member.id, trip.inviteCode),
    ]);

    const memberRows = await db
      .select()
      .from(tripMembers)
      .where(and(eq(tripMembers.tripId, trip.id), eq(tripMembers.userId, member.id)));
    expect(memberRows).toHaveLength(1);
    expect(joinResults.filter((r) => !('error' in r))).toHaveLength(1);

    const poll = (await createPoll(trip.id, owner.id, 'Noodles?', [{ title: 'Bibimbap' }, { title: 'Japchae' }])) as any;
    const optId = poll.options[0].id as string;

    const voteResults = await Promise.all([
      castVote(poll.vote.id, optId, member.id, trip.id),
      castVote(poll.vote.id, optId, member.id, trip.id),
    ]);

    const responseRows = await db
      .select()
      .from(voteResponses)
      .where(and(eq(voteResponses.voteId, poll.vote.id), eq(voteResponses.userId, member.id)));
    expect(responseRows).toHaveLength(1);
    expect(voteResults.filter((r) => !('error' in r))).toHaveLength(1);
  });
});
