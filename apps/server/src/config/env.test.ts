import { describe, it, expect } from 'vitest';
import { validateEnv, parseCorsOrigins } from './env.js';

describe('env configuration', () => {
  describe('parseCorsOrigins', () => {
    it('returns undefined when unset or wildcard', () => {
      expect(parseCorsOrigins(undefined)).toBeUndefined();
      expect(parseCorsOrigins('')).toBeUndefined();
      expect(parseCorsOrigins('*')).toBeUndefined();
      expect(parseCorsOrigins('https://a.example, *')).toBeUndefined();
    });

    it('parses trimmed comma-separated origins', () => {
      expect(parseCorsOrigins(' http://localhost:3000 , https://app.tripsync.dev ')).toEqual([
        'http://localhost:3000',
        'https://app.tripsync.dev',
      ]);
    });
  });

  describe('validateEnv', () => {
    it('allows development defaults when optional values are omitted', () => {
      const cfg = validateEnv({ NODE_ENV: 'development' });
      expect(cfg.NODE_ENV).toBe('development');
      expect(cfg.PORT).toBe(4000);
      expect(cfg.JWT_SECRET).toBe('dev-secret-change-in-production');
      expect(cfg.TRUST_PROXY).toBe(1);
    });

    it('fails fast in production when NEXTAUTH_SECRET is missing, weak, or default', () => {
      expect(() =>
        validateEnv({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://user:pass@db:5432/tripsync',
        })
      ).toThrow(/NEXTAUTH_SECRET/);

      expect(() =>
        validateEnv({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://user:pass@db:5432/tripsync',
          NEXTAUTH_SECRET: 'dev-secret-change-in-production',
        })
      ).toThrow(/NEXTAUTH_SECRET/);

      expect(() =>
        validateEnv({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://user:pass@db:5432/tripsync',
          NEXTAUTH_SECRET: 'short-secret',
        })
      ).toThrow(/NEXTAUTH_SECRET/);
    });

    it('fails fast in production when DATABASE_URL is missing', () => {
      expect(() =>
        validateEnv({
          NODE_ENV: 'production',
          NEXTAUTH_SECRET: 'a-very-strong-production-secret-at-least-32-chars',
        })
      ).toThrow(/DATABASE_URL/);
    });

    it('succeeds in production with strong secret and explicit DATABASE_URL', () => {
      const cfg = validateEnv({
        NODE_ENV: 'production',
        PORT: '8080',
        DATABASE_URL: 'postgresql://user:pass@db:5432/tripsync',
        REDIS_URL: 'rediss://cache:6379',
        NEXTAUTH_SECRET: 'a-very-strong-production-secret-at-least-32-chars',
        CORS_ORIGIN: 'https://tripsync.example',
        TRUST_PROXY: 'false',
      });

      expect(cfg.NODE_ENV).toBe('production');
      expect(cfg.PORT).toBe(8080);
      expect(cfg.TRUST_PROXY).toBe(false);
      expect(cfg.CORS_ORIGINS).toEqual(['https://tripsync.example']);
    });
  });
});
