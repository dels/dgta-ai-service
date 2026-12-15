import { describe, expect, it } from 'vitest';
import { loadEnv, EnvValidationError } from './env.js';

const baseEnv = {
  NODE_ENV: 'development',
  PORT: '3000',
  APP_URL: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  SESSION_SECRET: 'a'.repeat(64),
  AI_PROVIDER: 'mock',
  OPENAI_STORE: 'false',
  AUTH_MODE: 'magic-link',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'no-reply@dgta.example',
  INITIAL_ADMIN_EMAIL: 'admin@dgta.example',
  LOG_LEVEL: 'info',
};

describe('loadEnv', () => {
  it('parses a valid development env', () => {
    const env = loadEnv(baseEnv);
    expect(env.port).toBe(3000);
    expect(env.aiProvider).toBe('mock');
  });

  it('rejects a missing SESSION_SECRET', () => {
    const { SESSION_SECRET, ...rest } = baseEnv;
    expect(() => loadEnv(rest)).toThrow(EnvValidationError);
  });

  it('rejects AUTH_MODE=oidc without OIDC_ISSUER in production', () => {
    expect(() =>
      loadEnv({ ...baseEnv, NODE_ENV: 'production', AUTH_MODE: 'oidc' }),
    ).toThrow(EnvValidationError);
  });

  it('rejects OPENAI_STORE=true in production', () => {
    expect(() =>
      loadEnv({ ...baseEnv, NODE_ENV: 'production', OPENAI_STORE: 'true' }),
    ).toThrow(EnvValidationError);
  });

  it('accepts a complete production env', () => {
    const env = loadEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      APP_URL: 'https://ki.dgta.example',
      SESSION_SECRET: 'b'.repeat(64),
      TRUSTED_PROXY_HOPS: '2',
    });
    expect(env.nodeEnv).toBe('production');
  });

  it('defaults TRUSTED_PROXY_HOPS to 0 and GIT_HASH to "unknown" when unset', () => {
    const env = loadEnv(baseEnv);
    expect(env.trustedProxyHops).toBe(0);
    expect(env.gitHash).toBe('unknown');
  });

  it('coerces TRUSTED_PROXY_HOPS and exposes GIT_HASH verbatim when set', () => {
    const env = loadEnv({ ...baseEnv, TRUSTED_PROXY_HOPS: '3', GIT_HASH: 'abc123' });
    expect(env.trustedProxyHops).toBe(3);
    expect(env.gitHash).toBe('abc123');
  });

  it('rejects TRUSTED_PROXY_HOPS left at its default of 0 in production', () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        APP_URL: 'https://ki.dgta.example',
        SESSION_SECRET: 'b'.repeat(64),
      }),
    ).toThrow(EnvValidationError);
  });

  it('rejects a negative TRUSTED_PROXY_HOPS', () => {
    expect(() => loadEnv({ ...baseEnv, TRUSTED_PROXY_HOPS: '-1' })).toThrow(EnvValidationError);
  });

  it('rejects an invalid APP_URL', () => {
    expect(() => loadEnv({ ...baseEnv, APP_URL: 'not-a-url' })).toThrow(
      EnvValidationError,
    );
  });

  it('rejects an invalid AI_PROVIDER value', () => {
    expect(() => loadEnv({ ...baseEnv, AI_PROVIDER: 'anthropic' })).toThrow(
      EnvValidationError,
    );
  });

  it('rejects AUTH_MODE=oidc missing only OIDC_CLIENT_SECRET in production', () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        APP_URL: 'https://ki.dgta.example',
        SESSION_SECRET: 'b'.repeat(64),
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://idp.dgta.example',
        OIDC_CLIENT_ID: 'client-id',
      }),
    ).toThrow(EnvValidationError);
  });

  it('accepts AUTH_MODE=oidc with all OIDC fields set in production', () => {
    const env = loadEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      APP_URL: 'https://ki.dgta.example',
      SESSION_SECRET: 'b'.repeat(64),
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://idp.dgta.example',
      OIDC_CLIENT_ID: 'client-id',
      OIDC_CLIENT_SECRET: 'client-secret',
      TRUSTED_PROXY_HOPS: '2',
    });
    expect(env.authMode).toBe('oidc');
  });

  it('rejects a non-https:// OIDC_ISSUER in production', () => {
    try {
      loadEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        APP_URL: 'https://ki.dgta.example',
        SESSION_SECRET: 'b'.repeat(64),
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'http://idp.dgta.example',
        OIDC_CLIENT_ID: 'client-id',
        OIDC_CLIENT_SECRET: 'client-secret',
      });
      expect.unreachable('loadEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const issues = (error as EnvValidationError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path.join('.') === 'OIDC_ISSUER' &&
            issue.message === 'OIDC_ISSUER must use https:// in production',
        ),
      ).toBe(true);
    }
  });

  it('allows a plain http:// OIDC_ISSUER outside production (development)', () => {
    const env = loadEnv({
      ...baseEnv,
      NODE_ENV: 'development',
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'http://localhost:4000',
      OIDC_CLIENT_ID: 'client-id',
      OIDC_CLIENT_SECRET: 'client-secret',
    });
    expect(env.oidcIssuer).toBe('http://localhost:4000');
  });

  it('allows a plain http:// OIDC_ISSUER outside production (test, e.g. the mock IdP fixture)', () => {
    const env = loadEnv({
      ...baseEnv,
      NODE_ENV: 'test',
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'http://127.0.0.1:54321',
      OIDC_CLIENT_ID: 'client-id',
      OIDC_CLIENT_SECRET: 'client-secret',
    });
    expect(env.oidcIssuer).toBe('http://127.0.0.1:54321');
  });

  it('rejects a non-numeric PORT', () => {
    expect(() => loadEnv({ ...baseEnv, PORT: 'abc' })).toThrow(
      EnvValidationError,
    );
  });

  it('rejects a non-numeric SMTP_PORT', () => {
    expect(() => loadEnv({ ...baseEnv, SMTP_PORT: 'abc' })).toThrow(
      EnvValidationError,
    );
  });

  it('rejects a SESSION_SECRET shorter than 64 chars in production', () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        APP_URL: 'https://ki.dgta.example',
        SESSION_SECRET: 'short',
      }),
    ).toThrow(EnvValidationError);
  });

  it('treats empty optional values (e.g. unset OIDC_ISSUER="") as absent in development', () => {
    const env = loadEnv({
      ...baseEnv,
      OPENAI_API_KEY: '',
      OIDC_ISSUER: '',
      OIDC_CLIENT_ID: '',
      OIDC_CLIENT_SECRET: '',
    });
    expect(env.openaiApiKey).toBeUndefined();
  });

  it('rejects AUTH_MODE=oidc with empty-string OIDC fields in production', () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        APP_URL: 'https://ki.dgta.example',
        SESSION_SECRET: 'b'.repeat(64),
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: '',
        OIDC_CLIENT_ID: '',
        OIDC_CLIENT_SECRET: '',
      }),
    ).toThrow(EnvValidationError);
  });

  it('parses a NODE_ENV=test env (vitest sets this for its own run)', () => {
    const env = loadEnv({ ...baseEnv, NODE_ENV: 'test' });
    expect(env.nodeEnv).toBe('test');
  });

  it('exposes the raw ZodIssue list on EnvValidationError', () => {
    try {
      const { SESSION_SECRET, ...rest } = baseEnv;
      loadEnv(rest);
      expect.unreachable('loadEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as EnvValidationError).issues.length).toBeGreaterThan(0);
    }
  });
});
