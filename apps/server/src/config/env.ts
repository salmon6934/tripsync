import { z } from 'zod';

const DEV_FALLBACK_SECRET = 'dev-secret-change-in-production';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tripsync:tripsync_dev@localhost:5433/tripsync'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  NEXTAUTH_SECRET: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  TRUST_PROXY: z
    .union([z.literal('true'), z.literal('false'), z.coerce.number().int().min(0)])
    .optional(),
  GEOCODE_USER_AGENT: z.string().optional(),
});

export interface AppEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  PORT: number;
  DATABASE_URL: string;
  REDIS_URL: string;
  JWT_SECRET: string;
  CORS_ORIGINS: string[] | undefined;
  TRUST_PROXY: boolean | number;
  GEOCODE_USER_AGENT?: string;
}

/**
 * Parses a comma-separated CORS_ORIGIN string into a list of origins, or
 * returns undefined when unset/wildcard so dev callers can allow '*'.
 */
export function parseCorsOrigins(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0 || list.includes('*')) return undefined;
  return list;
}

function parseTrustProxy(raw: 'true' | 'false' | number | undefined): boolean | number {
  if (raw === undefined || raw === 'true') return 1;
  if (raw === 'false') return false;
  return raw;
}

/**
 * Validates environment variables and fails fast in production if critical
 * security settings (such as NEXTAUTH_SECRET) are missing or weak.
 */
export function validateEnv(rawEnv: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid server environment configuration: ${details}`);
  }

  const data = parsed.data;
  const secret = data.NEXTAUTH_SECRET?.trim();

  if (data.NODE_ENV === 'production') {
    if (!secret || secret === DEV_FALLBACK_SECRET || secret.length < 32) {
      throw new Error(
        'NEXTAUTH_SECRET must be set to a strong secret (>= 32 characters) in production'
      );
    }
    if (!rawEnv.DATABASE_URL?.trim()) {
      throw new Error('DATABASE_URL must be explicitly set in production');
    }
  }

  return {
    NODE_ENV: data.NODE_ENV,
    PORT: data.PORT,
    DATABASE_URL: data.DATABASE_URL,
    REDIS_URL: data.REDIS_URL,
    JWT_SECRET: secret || DEV_FALLBACK_SECRET,
    CORS_ORIGINS: parseCorsOrigins(data.CORS_ORIGIN),
    TRUST_PROXY: parseTrustProxy(data.TRUST_PROXY),
    GEOCODE_USER_AGENT: data.GEOCODE_USER_AGENT,
  };
}

export const env = validateEnv();
