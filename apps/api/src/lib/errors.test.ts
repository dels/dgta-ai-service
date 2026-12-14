import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { ProblemDetailsError, problemDetailsMiddleware } from './errors.js';

function appWithRoute(
  handler: express.RequestHandler,
  opts?: { logger?: { error: (...args: unknown[]) => void } },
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

  it('passes through an exposed 4xx error from middleware (e.g. body-parser payload-too-large) as problem+json, not a 500', async () => {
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
