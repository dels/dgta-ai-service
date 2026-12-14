import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { ProblemDetailsError, problemDetailsMiddleware } from './errors.js';

/**
 * Defaults to a no-op spy logger so these tests never fall through to
 * `problemDetailsMiddleware`'s `console.error` fallback (which would print a
 * real stack trace to the test runner's stderr on every run) — only the
 * dedicated fallback test below deliberately exercises that branch, with
 * `console.error` itself mocked.
 */
function appWithRoute(
  handler: express.RequestHandler,
  opts: { logger?: { error: (...args: unknown[]) => void } } = { logger: { error: vi.fn() } },
) {
  const app = express();
  app.get('/boom', handler);
  app.use(problemDetailsMiddleware(opts));
  return app;
}

describe('problemDetailsMiddleware', () => {
  it('renders a thrown ProblemDetailsError as application/problem+json', async () => {
    const app = appWithRoute(() => {
      throw new ProblemDetailsError({ status: 404, title: 'Not Found', detail: 'no such thing' });
    });
    const res = await request(app).get('/boom');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ title: 'Not Found', status: 404, detail: 'no such thing' });
  });

  it('renders an unexpected error as a generic 500 without leaking internals', async () => {
    const app = appWithRoute(() => {
      throw new Error('leaky stack trace detail');
    });
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    const body = res.body as { detail?: string; title?: string; type?: string };
    expect(JSON.stringify(body)).not.toContain('leaky stack trace detail');
    expect(body).toMatchObject({ type: 'about:blank', title: 'Internal Server Error', status: 500 });
  });

  it('logs the real unexpected error at error level, serialized under `err`, not string-concatenated', async () => {
    const error = vi.fn();
    const app = appWithRoute(
      () => {
        throw new Error('leaky stack trace detail');
      },
      { logger: { error } },
    );
    await request(app).get('/boom');
    expect(error).toHaveBeenCalledTimes(1);
    const [arg] = error.mock.calls[0] as [{ err: unknown }];
    expect(arg.err).toBeInstanceOf(Error);
    expect((arg.err as Error).message).toBe('leaky stack trace detail');
  });

  it('falls back to console.error when no logger is injected and the request has no req.log (e.g. a plain unit test)', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = express();
    app.get('/boom', () => {
      throw new Error('leaky stack trace detail');
    });
    app.use(problemDetailsMiddleware());
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(consoleError).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it('rejects a body larger than the configured limit with exactly 413, as problem+json, not a 500', async () => {
    const app = express();
    app.use(express.json({ limit: '1b' }));
    app.post('/boom', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(problemDetailsMiddleware());
    const res = await request(app)
      .post('/boom')
      .set('Content-Type', 'application/json')
      .send({ large: 'x'.repeat(100) });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.body as { detail?: string };
    expect(JSON.stringify(body)).not.toMatch(/at JSON\.parse|node_modules|\.js:\d+:\d+/);
  });

  it('passes through an exposed 4xx error from middleware (e.g. malformed JSON) as problem+json, not a 500', async () => {
    const app = express();
    app.use(express.json());
    app.post('/boom', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(problemDetailsMiddleware());
    const res = await request(app)
      .post('/boom')
      .set('Content-Type', 'application/json')
      .send('{not valid json');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
  });
});
