import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

/**
 * End-to-end test over the full running stack (Postgres + Mailpit started
 * separately via `docker compose up -d postgres mailpit` / `bin/dev-up` —
 * NOT managed here, since they're long-lived dev dependencies, not
 * per-test-run processes; apps/api and apps/web ARE managed here, since
 * they need to be the exact code under test). `webServer` as an array
 * (confirmed against @playwright/test@1.66.0's own `TestConfig.webServer?:
 * TestConfigWebServer | TestConfigWebServer[]` type) starts both and waits
 * for each to report healthy before any test runs.
 *
 * `reuseExistingServer: !process.env.CI` lets a developer who already has
 * `pnpm dev` running locally reuse it (faster iteration), while CI always
 * starts fresh servers it fully controls.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  // Deliberately 0, even in CI: a retry that happens to pass would hide a
  // real intermittent failure behind a green run instead of surfacing it
  // (see this project's CLAUDE.md "green means clean" rule) — a flaky test
  // found here must be fixed, not silently retried away.
  retries: 0,
  workers: 1,
  reporter: [['html', { open: 'never' }], ['list']],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'pnpm --filter @dgta/api dev',
      cwd: repoRoot,
      url: 'http://localhost:3000/health/live',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: 'pnpm --filter @dgta/web dev',
      cwd: repoRoot,
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});
