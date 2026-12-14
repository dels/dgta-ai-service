import { loadEnv, type AppEnv } from '../config/env.js';

/**
 * Same fixture values as Task 2's env.test.ts `baseEnv`, run through the
 * real `loadEnv` so every later test file gets a valid `AppEnv` without
 * repeating the object literal. `LOG_LEVEL` is deliberately `'fatal'`
 * (rather than Task 2's `'info'`): any test that builds a real app via
 * `createApp` wires pino-http, which would otherwise log every Supertest
 * request to stdout and contaminate the "scan for warnings" check that
 * verification runs demand — tests that want to assert on log output
 * construct their own logger (see logger.test.ts) instead of going through
 * this helper.
 */
export function testEnv(overrides: Partial<Record<string, string>> = {}): AppEnv {
  return loadEnv({
    NODE_ENV: 'test',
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
    LOG_LEVEL: 'fatal',
    ...overrides,
  });
}
