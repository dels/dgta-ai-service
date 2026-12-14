import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

// Same dist-exclusion convention as apps/api/vitest.config.ts and
// packages/shared/vitest.config.ts — without it, Vitest also picks up and
// re-runs compiled dist/*.test.js output alongside the real src/*.test.ts
// source after a `pnpm --filter @dgta/web build`, silently double-running
// every test (Task 1's finding, carried forward in Task 13's own brief).
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(here, './src'),
    },
  },
  test: {
    // jsdom by default for component/hook tests (React Testing Library
    // needs a DOM); sse.test.ts overrides this to 'node' per-file via a
    // `// @vitest-environment node` pragma — jsdom's cross-realm
    // ReadableStream/Uint8Array instances produce confusing failures that
    // have nothing to do with the SSE parsing logic under test there.
    environment: 'jsdom',
    setupFiles: ['./src/test/setupTests.ts'],
    // `e2e/**` holds Playwright specs (`test()` from `@playwright/test`, a
    // different test runner's global) — without this exclude, Vitest's
    // default `**/*.spec.ts` include pattern would also collect
    // `e2e/chat.spec.ts` and fail the unit suite on a global it never set up.
    exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
  },
});
