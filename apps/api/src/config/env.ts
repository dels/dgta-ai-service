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
  });

/**
 * Parses and validates `process.env` (or any `NodeJS.ProcessEnv`-shaped
 * object) into a typed, camelCased application config. Every later module
 * imports this instead of reading `process.env` directly.
 *
 * Throws {@link EnvValidationError} on any missing/invalid field, or on a
 * production-only cross-field rule violation (short/missing
 * `SESSION_SECRET`, `OPENAI_STORE` not `false`, an incomplete OIDC
 * configuration while `AUTH_MODE=oidc`, or an `OIDC_ISSUER` that isn't
 * `https://` while `AUTH_MODE=oidc`).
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
    logLevel: parsed.LOG_LEVEL,
  };
}

export type AppEnv = ReturnType<typeof loadEnv>;
