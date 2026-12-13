import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const connectionString =
  process.env.DATABASE_URL ??
  'postgresql://tripsync:tripsync_dev@localhost:5433/tripsync';

// Connection pool for queries
const client = postgres(connectionString);

let queryHook: ((query: string) => void) | null = null;

export function setQueryHook(hook: ((query: string) => void) | null): void {
  queryHook = hook;
}

export const db = drizzle(client, {
  schema,
  logger: {
    logQuery(query: string) {
      queryHook?.(query);
    },
  },
});

export { client };
