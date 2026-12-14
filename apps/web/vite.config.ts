import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

// Same-origin-in-dev proxy: the browser only ever talks to this Vite dev
// server (port 5173, matching APP_URL in .env.example and the magic-link
// URL apps/api's mailer builds), which forwards /api to apps/api's real
// port (3000). This keeps CORS/CSRF cookie behavior identical between dev
// and a real single-origin production deployment — no cross-origin cookie
// edge cases to special-case here that wouldn't also apply in prod.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(here, './src'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: false,
      },
    },
  },
  // `vite preview` serves the real production build (dist/) — useful for
  // locally checking the built app against the exact CSP apps/api's Helmet
  // config sends for its own responses (see Task 13's report, "CSP
  // style-src question"), since the plain `vite` dev server injects inline
  // styles/scripts (HMR, React Fast Refresh) that would fail that CSP
  // regardless of anything this app's own code does. Not itself evidence of
  // what a real deployment needs — this repo has no process yet that serves
  // the built SPA with any CSP header in production (Plan 3's concern) —
  // only a convenient, repeatable way to reproduce that check locally.
  preview: {
    port: 4173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: false,
      },
    },
    headers: {
      // EXPERIMENT (see Task 13's report for the final decision + evidence):
      // 'unsafe-inline' added to style-src only, to test whether that alone
      // (no script-src relaxation) is sufficient for Radix UI's
      // floating/portal positioning (Dialog, DropdownMenu, ScrollArea,
      // Sonner's notification region all set inline `style` for computed
      // position/z-index — there is no static-stylesheet way to express
      // "wherever the trigger element currently is").
      'Content-Security-Policy':
        "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';" +
        "frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';" +
        "script-src-attr 'none';style-src 'self' 'unsafe-inline';upgrade-insecure-requests;connect-src 'self'",
    },
  },
});
