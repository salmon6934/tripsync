import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_ENV_PATH = path.resolve(__dirname, '../../../../.env');

/**
 * Populates process.env from the repo root `.env` (without overwriting existing
 * env vars such as CI secrets or DATABASE_URL_TEST) before DB/Redis clients load.
 */
export function loadTestEnv(): void {
  if (!fs.existsSync(ROOT_ENV_PATH)) return;
  const content = fs.readFileSync(ROOT_ENV_PATH, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  if (process.env.DATABASE_URL_TEST) {
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  }
  if (process.env.REDIS_URL_TEST) {
    process.env.REDIS_URL = process.env.REDIS_URL_TEST;
  }
}

loadTestEnv();

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL_TEST ||
  process.env.DATABASE_URL ||
  'postgresql://tripsync:tripsync_dev@localhost:5433/tripsync';

export const TEST_REDIS_URL =
  process.env.REDIS_URL_TEST || process.env.REDIS_URL || 'redis://localhost:6379';

export function createTestRedisClient(): Redis {
  const options = TEST_REDIS_URL.startsWith('rediss://') ? { tls: {} } : {};
  const client = new Redis(TEST_REDIS_URL, {
    ...options,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    lazyConnect: true,
  });
  // Prevent Node/Vitest unhandled 'error' event noise when Redis is offline.
  client.on('error', () => {});
  return client;
}

/**
 * Verifies Postgres and Redis connectivity up front with an actionable error
 * message when local Docker containers are not running.
 */
export async function assertDatastoresReachable(): Promise<void> {
  const { db } = await import('../db/index.js');
  try {
    await db.execute(sql`SELECT 1`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Integration test Postgres unreachable (${TEST_DATABASE_URL}). Start containers via "npm run docker:up" and push schema before running test:integration. Cause: ${message}`
    );
  }

  const redis = createTestRedisClient();
  try {
    await redis.connect();
    const pong = await redis.ping();
    if (pong !== 'PONG') {
      throw new Error(`Unexpected Redis PING response: ${pong}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Integration test Redis unreachable (${TEST_REDIS_URL}). Start containers via "npm run docker:up" before running test:integration. Cause: ${message}`
    );
  } finally {
    redis.disconnect();
  }
}

/**
 * Truncates all application tables in dependency-safe order between integration tests.
 */
export async function resetDatabase(): Promise<void> {
  const { db } = await import('../db/index.js');
  await db.execute(sql`
    TRUNCATE TABLE
      activity_log,
      notifications,
      settlements,
      expense_splits,
      expenses,
      vote_responses,
      vote_options,
      votes,
      activity_blocks,
      days,
      trip_members,
      trips,
      users
    RESTART IDENTITY CASCADE
  `);
}

/**
 * Clears test keys in Redis (`presence:*`, `geocode:*`, `nearby:*`).
 */
export async function resetRedis(redis: Redis): Promise<void> {
  const patterns = ['presence:*', 'geocode:*', 'nearby:*', 'smoke:*'];
  for (const pattern of patterns) {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }
}

export async function closeDatastores(): Promise<void> {
  const { client } = await import('../db/index.js');
  await client.end({ timeout: 3 });
}
