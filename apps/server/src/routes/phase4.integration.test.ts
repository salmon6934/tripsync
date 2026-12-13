import { createServer, Server as HttpServer } from 'node:http';
import request from 'supertest';
import { Express } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { signToken } from '../middleware/auth.js';
import { setRedisClient } from '../services/presence.service.js';
import { createTrip, joinTrip } from '../services/trip.service.js';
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

describe('Phase 4 feature completion & validation integration tests', () => {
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

  it('Task 4.1: GET /api/trips/:id/votes returns tallies and userOptionId for reload persistence', async () => {
    const owner = await seedUser('p4-owner@example.com', 'Owner');
    const editor = await seedUser('p4-editor@example.com', 'Editor');

    const trip = await createTrip(owner.id, {
      title: 'Poll Reload Trip',
      destination: 'Tokyo',
      startDate: new Date('2026-09-01T00:00:00Z'),
      endDate: new Date('2026-09-02T00:00:00Z'),
    });
    await joinTrip(editor.id, trip.inviteCode);

    const { body: created } = await request(app)
      .post(`/api/trips/${trip.id}/votes`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        question: 'Museum?',
        options: [{ title: 'TeamLab' }, { title: 'Ghibli' }],
      })
      .expect(201);

    const voteId = created.vote.id as string;
    const opt1Id = created.options[0].id as string;

    await request(app)
      .post(`/api/votes/${voteId}/respond`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ optionId: opt1Id })
      .expect(201);

    // Owner sees userOptionId = opt1Id and tallies count 1
    const ownerList = await request(app)
      .get(`/api/trips/${trip.id}/votes`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(ownerList.body.votes).toHaveLength(1);
    expect(ownerList.body.votes[0].userOptionId).toBe(opt1Id);
    expect(ownerList.body.votes[0].tallies).toEqual([{ optionId: opt1Id, count: 1 }]);

    // Editor has not voted: sees userOptionId = null and tallies count 1
    const editorList = await request(app)
      .get(`/api/trips/${trip.id}/votes`)
      .set('Authorization', `Bearer ${editor.token}`)
      .expect(200);
    expect(editorList.body.votes[0].userOptionId).toBeNull();
    expect(editorList.body.votes[0].tallies).toEqual([{ optionId: opt1Id, count: 1 }]);
  });

  it('Task 4.2: guest upgrades via POST /api/auth/upgrade, retains trips, and logs back in', async () => {
    const guestRes = await request(app).post('/api/auth/guest').send({}).expect(201);
    const guestToken = guestRes.body.token as string;
    expect(guestRes.body.user.isGuest).toBe(true);

    const tripRes = await request(app)
      .post('/api/trips')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({
        title: 'Guest Created Trip',
        destination: 'Lisbon',
        startDate: '2026-10-01',
        endDate: '2026-10-02',
      })
      .expect(201);
    const tripId = tripRes.body.trip.id as string;

    const upgradeRes = await request(app)
      .post('/api/auth/upgrade')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({
        email: 'upgraded@example.com',
        password: 'StrongPassword123',
        name: 'Upgraded Traveler',
      })
      .expect(200);

    expect(upgradeRes.body.user.isGuest).toBe(false);
    expect(upgradeRes.body.user.email).toBe('upgraded@example.com');

    // Can log back in with new credentials and still access the trip
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'upgraded@example.com',
        password: 'StrongPassword123',
      })
      .expect(200);

    expect(loginRes.body.user.isGuest).toBe(false);
    const tripsList = await request(app)
      .get('/api/trips')
      .set('Authorization', `Bearer ${loginRes.body.token}`)
      .expect(200);
    expect(tripsList.body.trips.some((t: any) => t.id === tripId)).toBe(true);
  });

  it('Task 4.3: rejects javascript:/data: URLs and malformed presence:editing payloads', async () => {
    const owner = await seedUser('val-owner@example.com', 'Owner');
    const trip = await createTrip(owner.id, {
      title: 'Validation Trip',
      destination: 'Rome',
      startDate: new Date('2026-11-01T00:00:00Z'),
      endDate: new Date('2026-11-02T00:00:00Z'),
    });

    await request(app)
      .put(`/api/trips/${trip.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ coverImageUrl: 'javascript:alert(1)' })
      .expect(400);

    await request(app)
      .post(`/api/trips/${trip.id}/votes`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        question: 'Link check?',
        options: [
          { title: 'Bad', link: 'data:text/html,<script>alert(1)</script>' },
          { title: 'Good', link: 'https://example.com' },
        ],
      })
      .expect(400);

    const sock = await connectSocket(owner.token);
    await emitWithAck(sock, 'join:trip', trip.id);

    const errPromise = new Promise<any>((resolve) => {
      sock.once('trip:error', (payload) => resolve(payload));
    });
    sock.emit('presence:editing', { blockId: 'not-a-uuid' });

    const errPayload = await errPromise;
    expect(errPayload.error).toBe('VALIDATION_ERROR');
  });
});
