import { z } from 'zod';

/**
 * Thrown by {@link loadEnv} when the raw process environment fails Zod
 * validation (missing/invalid fields, or a production-only cross-field rule).
 * Callers should treat this as fatal at startup.
 */
export class EnvValidationError extends Error {
  readonly issues: z.ZodIssue[];

  constructor(issues: z.ZodIssue[]) {
    const summary = issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    super(`Invalid environment configuration: ${summary}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

/**
 * `.env` files commonly leave optional secrets/URLs blank (`KEY=`), which
 * `--env-file`/dotenv loaders surface as `""`, not as "unset". Treat an
 * empty string the same as "absent" for every optional field so a freshly
 * generated `.env` (see bin/init-env) round-trips through this schema the
 * same way a truly-unset variable would.
 */
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value === '' ? undefined : value;

const optionalString = () => z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = () => z.preprocess(emptyToUndefined, z.url().optional());

const envSchema = z
  .object({
    // --- Runtime ---
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive(),
    APP_URL: z.url(),

    // --- Database ---
    DATABASE_URL: z.string().min(1),

    // --- Sessions / CSRF ---
    SESSION_SECRET: z.string().min(1),

    // --- AI Provider ---
    AI_PROVIDER: z.enum(['mock', 'openai']),
    OPENAI_API_KEY: optionalString(),
    OPENAI_MODEL: optionalString(),
    OPENAI_STORE: z.stringbool().default(false),

    // --- Auth ---
    AUTH_MODE: z.enum(['magic-link', 'oidc']),
    OIDC_ISSUER: optionalUrl(),
    OIDC_CLIENT_ID: optionalString(),
    OIDC_CLIENT_SECRET: optionalString(),

    // --- Outbound email (magic links) ---
    SMTP_HOST: z.string().min(1),
    SMTP_PORT: z.coerce.number().int().positive(),
    SMTP_USER: optionalString(),
    SMTP_PASSWORD: optionalString(),
    SMTP_FROM: z.email(),

    // --- Bootstrap ---
    INITIAL_ADMIN_EMAIL: z.email(),

    // --- Reverse proxy ---
    // Number of reverse-proxy hops BETWEEN the true client and this process
    // that each append their own address to X-Forwarded-For — fed straight
    // into Express's `app.set('trust proxy', N)` (see app.ts). Defaults to 0
    // (no proxy at all — correct for local dev, where the browser/Playwright
    // talks to this process directly or through Vite's dev proxy, which
    // doesn't touch X-Forwarded-For). Required to be explicit and >=1 in
    // production (see the superRefine below): silently trusting 0 hops in
    // front of a real reverse-proxy chain would resolve every request's
    // `req.ip` to the proxy's own address, collapsing the magic-link rate
    // limit (keyed on IP — see modules/auth/rateLimit.ts) into one shared
    // bucket for the whole organization — the exact bug this field exists
    // to prevent (docs/follow-ups.md's "`trust proxy` is not configured"
    // entry).
    //
    // This is the TOTAL number of reverse-proxy hops between the true
    // client and this process — in this project's real deployment
    // (Phase 2), that's 3: host nginx (the public-facing perimeter) + edge
    // + web's nginx (which reverse-proxies /api/* to this process — see
    // apps/web/nginx.conf.template). Confirmed empirically (not assumed)
    // against Express's actual `trust proxy` behavior: the DIRECT TCP peer
    // (here, web's nginx) is counted as the nearest trusted hop
    // automatically whenever this is >=1, so the value is the total hop
    // count, not "hop count minus one for the direct connection" — see
    // modules/auth/routes.test.ts's "honors TRUSTED_PROXY_HOPS..." test for
    // the worked example this was verified against.
    //
    // A client-forged X-Forwarded-For prefix is harmless as long as this
    // count is EXACT: Express/proxy-addr walks in from the right (nearest
    // the server) exactly this many entries and stops there, so anything a
    // client prepends further left just sits unused beyond that boundary —
    // confirmed empirically (`XFF: "9.9.9.9, <real-client>, <hop>, <hop>"`
    // with this set to 3 still resolves to `<real-client>`, never `9.9.9.9`;
    // see routes.test.ts's "...even with a forged leading entry" test case).
    // The real danger is the opposite — OVER-trusting: if any hop in the
    // real chain (host nginx, edge, or web's nginx —
    // apps/web/nginx.conf.template) is ever misconfigured to NOT append its
    // own `$remote_addr` via `$proxy_add_x_forwarded_for`, the chain is
    // effectively one entry shorter than this count assumes, and the number
    // then walks one step too far left — onto a value that CAN be
    // client-influenced. This value must always equal the number of hops
    // that are GUARANTEED to each append exactly one real entry, never more
    // than that.
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

    // --- Deploy metadata ---
    // Baked into the production Docker images at build time (see
    // apps/api/Dockerfile's GIT_HASH build arg) and surfaced on
    // /health/live and /health/ready so a deploy can verify a newly-started
    // instance is actually running the expected commit before cutting
    // traffic over to it (see
    // docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md's
    // Phase 2). Not set at all outside a real container build (e.g. `pnpm
    // dev`), hence the default rather than a hard requirement.
    GIT_HASH: optionalString().default('unknown'),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info'),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') {
      return;
    }

    if (value.SESSION_SECRET.length < 64) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_SECRET'],
        message:
          'SESSION_SECRET must be set and at least 64 characters long in production (generate with: openssl rand -hex 32)',
      });
    }

    if (value.OPENAI_STORE !== false) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENAI_STORE'],
        message:
          'OPENAI_STORE must stay "false" in production until the zero-data-retention review is complete',
      });
    }

    if (value.AUTH_MODE === 'oidc') {
      (['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'] as const).forEach(
        (key) => {
          if (!value[key]) {
            ctx.addIssue({
              code: 'custom',
              path: [key],
              message: `${key} is required in production when AUTH_MODE=oidc`,
            });
          }
        },
      );

      // A plain `z.url()` (see `optionalUrl()` above) accepts any scheme, so
      // this is the one place that actually rejects a non-HTTPS issuer in
      // production — nothing else in this schema does. Only checked once
      // OIDC_ISSUER is confirmed present (the loop above already reports a
      // missing value) so this file emits one clear, admin-friendly issue
      // per problem instead of two overlapping ones for the same field.
      // Parsed via `URL.protocol` (WHATWG parsing, matching what
      // `oauth4webapi` itself does internally) rather than a raw
      // `startsWith('https://')` string check, so e.g. `HTTPS://...` isn't
      // wrongly rejected. `z.url()` already guarantees this parses.
      if (value.OIDC_ISSUER && new URL(value.OIDC_ISSUER).protocol !== 'https:') {
        ctx.addIssue({
          code: 'custom',
          path: ['OIDC_ISSUER'],
          message: 'OIDC_ISSUER must use https:// in production',
        });
      }
    }

    if (value.TRUSTED_PROXY_HOPS < 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRUSTED_PROXY_HOPS'],
        message:
          'TRUSTED_PROXY_HOPS must be explicitly set to at least 1 in production (the number ' +
          'of reverse-proxy hops in front of this process) — see env.ts for why trusting 0 ' +
          'hops here is never correct in production',
      });
    }
  });

/**
 * Parses and validates `process.env` (or any `NodeJS.ProcessEnv`-shaped
 * object) into a typed, camelCased application config. Every later module
 * imports this instead of reading `process.env` directly.
 *
 * Throws {@link EnvValidationError} on any missing/invalid field, or on a
 * production-only cross-field rule violation (short/missing
 * `SESSION_SECRET`, `OPENAI_STORE` not `false`, an incomplete OIDC
 * configuration while `AUTH_MODE=oidc`, an `OIDC_ISSUER` that isn't
 * `https://` while `AUTH_MODE=oidc`, or `TRUSTED_PROXY_HOPS` left at its
 * default of 0).
 */
export function loadEnv(rawEnv: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues);
  }

  const parsed = result.data;
  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    appUrl: parsed.APP_URL,
    databaseUrl: parsed.DATABASE_URL,
    sessionSecret: parsed.SESSION_SECRET,
    aiProvider: parsed.AI_PROVIDER,
    openaiApiKey: parsed.OPENAI_API_KEY,
    openaiModel: parsed.OPENAI_MODEL,
    openaiStore: parsed.OPENAI_STORE,
    authMode: parsed.AUTH_MODE,
    oidcIssuer: parsed.OIDC_ISSUER,
    oidcClientId: parsed.OIDC_CLIENT_ID,
    oidcClientSecret: parsed.OIDC_CLIENT_SECRET,
    smtpHost: parsed.SMTP_HOST,
    smtpPort: parsed.SMTP_PORT,
    smtpUser: parsed.SMTP_USER,
    smtpPassword: parsed.SMTP_PASSWORD,
    smtpFrom: parsed.SMTP_FROM,
    initialAdminEmail: parsed.INITIAL_ADMIN_EMAIL,
    trustedProxyHops: parsed.TRUSTED_PROXY_HOPS,
    gitHash: parsed.GIT_HASH,
    logLevel: parsed.LOG_LEVEL,
  };
}

export type AppEnv = ReturnType<typeof loadEnv>;
