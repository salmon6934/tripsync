import express from 'express';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertDatastoresReachable,
  closeDatastores,
  createTestRedisClient,
  resetRedis,
} from './integration.js';
import { db } from '../db/index.js';
import { healthRouter } from '../routes/health.js';
import { getRedisClient } from '../services/presence.service.js';

describe('Integration harness smoke test (Postgres + Redis)', () => {
  const redis = createTestRedisClient();
  let connected = false;

  beforeAll(async () => {
    await assertDatastoresReachable();
    await redis.connect();
    await resetRedis(redis);
    connected = true;
  });

  afterAll(async () => {
    if (connected) {
      await resetRedis(redis);
      getRedisClient().disconnect();
      await closeDatastores();
    }
    redis.disconnect();
  });

  it('executes live SQL against PostgreSQL and verifies schema tables exist', async () => {
    const result = await db.execute(sql`SELECT 1 AS ok`);
    expect(result[0]?.ok).toBe(1);

    const tables = await db.execute(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `);
    const names = new Set(tables.map((r) => String(r.table_name)));
    for (const required of ['users', 'trips', 'trip_members', 'days', 'activity_blocks', 'expenses', 'votes']) {
      expect(names.has(required)).toBe(true);
    }
  });

  it('executes live PING/SET/GET/DEL against Redis', async () => {
    expect(await redis.ping()).toBe('PONG');
    await redis.set('smoke:key', 'ok', 'EX', 10);
    expect(await redis.get('smoke:key')).toBe('ok');
    await redis.del('smoke:key');
  });

  it('serves /api/health/ready 200 via supertest against live datastores', async () => {
    const app = express();
    app.use('/api/health', healthRouter);

    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      db: true,
      redis: true,
      ready: true,
    });
  });
});
