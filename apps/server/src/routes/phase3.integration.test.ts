import { createServer, Server as HttpServer } from 'node:http';
import request from 'supertest';
import { Express } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';

import { createApp } from '../app.js';
import { db } from '../db/index.js';
import { days, trips, users } from '../db/schema.js';
import { signToken } from '../middleware/auth.js';
import { getOnlineMembers, setRedisClient } from '../services/presence.service.js';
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

describe('Phase 3 broadcasts, FK protection, date reconciliation & multi-tab presence', () => {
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

  it('Task 3.2: REST block mutations broadcast live to trip room and /:id/join is removed', async () => {
    const owner = await seedUser('rest-owner@example.com', 'Owner');
    const editor = await seedUser('rest-editor@example.com', 'Editor');

    const trip = await createTrip(owner.id, {
      title: 'REST Broadcast Trip',
      destination: 'Berlin',
      startDate: new Date('2026-06-01T00:00:00Z'),
      endDate: new Date('2026-06-02T00:00:00Z'),
    });
    await joinTrip(editor.id, trip.inviteCode);

    // Duplicate POST /api/trips/:id/join is removed
    await request(app)
      .post(`/api/trips/${trip.id}/join`)
      .set('Authorization', `Bearer ${editor.token}`)
      .send({ inviteCode: trip.inviteCode })
      .expect(404);

    const { body: daysBody } = await request(app)
      .get(`/api/trips/${trip.id}/days`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const day1Id = daysBody.days[0].id as string;
    const day2Id = daysBody.days[1].id as string;

    const editorSock = await connectSocket(editor.token);
    const joinAck = await emitWithAck(editorSock, 'join:trip', trip.id);
    expect(joinAck.ok).toBe(true);

    // 1. POST /:id/blocks -> block:created
    const createdPromise = new Promise<any>((resolve) => editorSock.once('block:created', resolve));
    const createRes = await request(app)
      .post(`/api/trips/${trip.id}/blocks`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ dayId: day1Id, title: 'Brandenburg Gate', category: 'activity' })
      .expect(201);
    const createdEvt = await createdPromise;
    expect(createdEvt.block.id).toBe(createRes.body.block.id);

    const blockId = createRes.body.block.id as string;

    // 2. PUT /:id/blocks/:blockId -> block:updated
    const updatedPromise = new Promise<any>((resolve) => editorSock.once('block:updated', resolve));
    await request(app)
      .put(`/api/trips/${trip.id}/blocks/${blockId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: 'Brandenburg Gate Tour' })
      .expect(200);
    const updatedEvt = await updatedPromise;
    expect(updatedEvt.block.title).toBe('Brandenburg Gate Tour');

    // 3. PUT /:id/blocks/move -> block:moved
    const movedPromise = new Promise<any>((resolve) => editorSock.once('block:moved', resolve));
    await request(app)
      .put(`/api/trips/${trip.id}/blocks/move`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ blockId, targetDayId: day2Id, beforeBlockId: null, afterBlockId: null })
      .expect(200);
    const movedEvt = await movedPromise;
    expect(movedEvt.block.dayId).toBe(day2Id);

    // 4. DELETE /:id/blocks/:blockId -> block:deleted
    const deletedPromise = new Promise<any>((resolve) => editorSock.once('block:deleted', resolve));
    await request(app)
      .delete(`/api/trips/${trip.id}/blocks/${blockId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const deletedEvt = await deletedPromise;
    expect(deletedEvt.blockId).toBe(blockId);
  });

  it('Task 3.3: ON DELETE RESTRICT protects shared trips from user delete & updateTrip reconciles days', async () => {
    const owner = await seedUser('fk-owner@example.com', 'Owner');
    const trip = await createTrip(owner.id, {
      title: 'FK & Dates Trip',
      destination: 'Prague',
      startDate: new Date('2026-07-01T00:00:00Z'),
      endDate: new Date('2026-07-03T00:00:00Z'),
    });

    // Attempting to delete user who owns a trip must fail (FK RESTRICT)
    await expect(db.delete(users).where(eq(users.id, owner.id))).rejects.toThrow();

    const [stillExists] = await db.select().from(trips).where(eq(trips.id, trip.id));
    expect(stillExists).toBeDefined();

    // Put a block on Day 3 (2026-07-03)
    const initialDays = await db
      .select()
      .from(days)
      .where(eq(days.tripId, trip.id))
      .orderBy(asc(days.dayNumber));
    expect(initialDays).toHaveLength(3);

    await createBlock(
      initialDays[2].id,
      trip.id,
      { dayId: initialDays[2].id, title: 'Charles Bridge', category: 'activity' },
      owner.id
    );

    // Shrinking endDate to 2026-07-02 (dropping Day 3 which has a block) returns 409 DAYS_HAVE_BLOCKS
    await request(app)
      .put(`/api/trips/${trip.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ endDate: '2026-07-02' })
      .expect(409);

    // Expanding range to 2026-06-30..2026-07-04 inserts new days and renumbers 1..5 cleanly
    await request(app)
      .put(`/api/trips/${trip.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ startDate: '2026-06-30', endDate: '2026-07-04' })
      .expect(200);

    const expandedDays = await db
      .select()
      .from(days)
      .where(eq(days.tripId, trip.id))
      .orderBy(asc(days.dayNumber));
    expect(expandedDays.map((d) => ({ dayNumber: d.dayNumber, date: d.date }))).toEqual([
      { dayNumber: 1, date: '2026-06-30' },
      { dayNumber: 2, date: '2026-07-01' },
      { dayNumber: 3, date: '2026-07-02' },
      { dayNumber: 4, date: '2026-07-03' },
      { dayNumber: 5, date: '2026-07-04' },
    ]);

    // Shrinking empty trailing Day 5 (2026-07-04) succeeds
    await request(app)
      .put(`/api/trips/${trip.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ startDate: '2026-06-30', endDate: '2026-07-03' })
      .expect(200);

    const shrunkDays = await db
      .select()
      .from(days)
      .where(eq(days.tripId, trip.id))
      .orderBy(asc(days.dayNumber));
    expect(shrunkDays).toHaveLength(4);
  });

  it('Task 3.5: closing one tab of a multi-tab user keeps presence alive until last tab disconnects', async () => {
    const owner = await seedUser('pres-owner@example.com', 'Owner');
    const collab = await seedUser('pres-collab@example.com', 'Collab');

    const trip = await createTrip(owner.id, {
      title: 'Multi-Tab Trip',
      destination: 'Vienna',
      startDate: new Date('2026-08-01T00:00:00Z'),
      endDate: new Date('2026-08-02T00:00:00Z'),
    });
    await joinTrip(collab.id, trip.inviteCode);

    const observerSock = await connectSocket(collab.token);
    await emitWithAck(observerSock, 'join:trip', trip.id);

    const tab1 = await connectSocket(owner.token);
    const tab2 = await connectSocket(owner.token);
    await emitWithAck(tab1, 'join:trip', trip.id);
    await emitWithAck(tab2, 'join:trip', trip.id);

    let leavesSeen = 0;
    observerSock.on('presence:leave', (payload) => {
      if (payload.userId === owner.id) leavesSeen++;
    });

    // Close Tab 1: owner still has Tab 2 open -> no presence:leave, still online in Redis
    tab1.disconnect();
    await new Promise((r) => setTimeout(r, 120));

    expect(leavesSeen).toBe(0);
    const onlineAfterTab1 = await getOnlineMembers(trip.id);
    expect(onlineAfterTab1.some((m) => m.userId === owner.id)).toBe(true);

    // Close Tab 2: last tab -> presence:leave fires and Redis removes owner
    const finalLeavePromise = new Promise<void>((resolve) => {
      observerSock.on('presence:leave', (payload) => {
        if (payload.userId === owner.id) resolve();
      });
    });
    tab2.disconnect();
    await finalLeavePromise;

    expect(leavesSeen).toBe(1);
    const onlineAfterTab2 = await getOnlineMembers(trip.id);
    expect(onlineAfterTab2.some((m) => m.userId === owner.id)).toBe(false);
  });
});
