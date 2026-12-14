import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';

// This project's vitest.config.ts does not enable `test.globals`, so
// @testing-library/react's own automatic-cleanup detection (which only
// looks for a true *global* `afterEach`) never engages — without this,
// every `render()`/`renderHook()` across a test file would stay mounted
// into the next test, and multiple tests rendering the same component
// would fail with "multiple elements found" once more than one is mounted
// at a time.
afterEach(() => {
  cleanup();
});

// jsdom doesn't implement Element.scrollIntoView at all (a well-known gap,
// not something this project's own code is wrong to call) — MessageList.tsx
// calls it to auto-scroll to the latest message. A no-op is sufficient for
// every test here; no test asserts on actual scroll position. Guarded by
// `typeof Element` because this setup file also runs for sse.test.ts, which
// deliberately overrides its Vitest environment to 'node' (see its own
// comment) — there is no DOM global there at all.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
