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

describe('Phase 5 Task 5.1: Atomic version CAS integration tests', () => {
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

  it('allows exactly 1 commit (version=2) and rejects the other with CONFLICT when 2 edits race on version=1', async () => {
    const owner = await seedUser('cas-owner@example.com', 'Owner');
    const editor = await seedUser('cas-editor@example.com', 'Editor');

    const trip = await createTrip(owner.id, {
      title: 'CAS Trip',
      destination: 'Zurich',
      startDate: new Date('2026-12-01T00:00:00Z'),
      endDate: new Date('2026-12-02T00:00:00Z'),
    });
    await joinTrip(editor.id, trip.inviteCode);

    const { body: daysBody } = await request(app)
      .get(`/api/trips/${trip.id}/days`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    const dayId = daysBody.days[0].id as string;

    const block = (await createBlock(
      dayId,
      trip.id,
      { dayId, title: 'Original Activity', category: 'activity' },
      owner.id
    ))!;
    expect(block.version).toBe(1);

    const sockOwner = await connectSocket(owner.token);
    const sockEditor = await connectSocket(editor.token);
    await emitWithAck(sockOwner, 'join:trip', trip.id);
    await emitWithAck(sockEditor, 'join:trip', trip.id);

    const [ack1, ack2] = await Promise.all([
      emitWithAck(sockOwner, 'block:update', {
        blockId: block.id,
        baseVersion: 1,
        title: 'Owner Edit',
      }),
      emitWithAck(sockEditor, 'block:update', {
        blockId: block.id,
        baseVersion: 1,
        title: 'Editor Edit',
      }),
    ]);

    const successes = [ack1, ack2].filter((a) => a.ok === true);
    const conflicts = [ack1, ack2].filter((a) => a.error === 'CONFLICT');

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(successes[0].block.version).toBe(2);
    expect(conflicts[0].block.version).toBe(2);
    expect(conflicts[0].block.title).toBe(successes[0].block.title);

    // Forced resolution using conflict.block.version (2) commits cleanly to version 3
    const forceAck = await emitWithAck(sockEditor, 'block:update', {
      blockId: block.id,
      baseVersion: conflicts[0].block.version,
      title: 'Merged Edit',
    });
    expect(forceAck.ok).toBe(true);
    expect(forceAck.block.version).toBe(3);

    const [persisted] = await db
      .select()
      .from(activityBlocks)
      .where(eq(activityBlocks.id, block.id));
    expect(persisted.version).toBe(3);
    expect(persisted.title).toBe('Merged Edit');
  });
});
