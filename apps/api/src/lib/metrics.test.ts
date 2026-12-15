import { describe, expect, it } from 'vitest';
import { createGenerationRegistry } from '../modules/conversations/streamService.js';
import { createMetrics } from './metrics.js';

describe('createMetrics', () => {
  it('exposes build_info with the configured revision as a label, value 1', async () => {
    const { register } = createMetrics({ gitHash: 'abc123', generationRegistry: createGenerationRegistry() });
    const body = await register.metrics();
    expect(body).toContain('build_info{revision="abc123"} 1');
  });

  it('exposes active_generations, re-read fresh on every scrape', async () => {
    const generationRegistry = createGenerationRegistry();
    const { register } = createMetrics({ gitHash: 'abc123', generationRegistry });

    const before = await register.metrics();
    expect(before).toContain('active_generations 0');

    let resolve!: () => void;
    generationRegistry.trackInFlight(new Promise<void>((r) => { resolve = r; }));

    const during = await register.metrics();
    expect(during).toContain('active_generations 1');

    resolve();
    await generationRegistry.waitForIdle();

    const after = await register.metrics();
    expect(after).toContain('active_generations 0');
  });

  it('records http_request_duration_seconds observations via the request-timing middleware', async () => {
    const { register, requestTimingMiddleware } = createMetrics({
      gitHash: 'abc123',
      generationRegistry: createGenerationRegistry(),
    });

    const fakeReq = { method: 'GET', baseUrl: '/api/assistants', route: { path: '/' } } as unknown as Parameters<
      typeof requestTimingMiddleware
    >[0];
    let finishHandler: (() => void) | undefined;
    const fakeRes = {
      statusCode: 200,
      on: (event: string, handler: () => void) => {
        if (event === 'finish') finishHandler = handler;
      },
    } as unknown as Parameters<typeof requestTimingMiddleware>[1];

    requestTimingMiddleware(fakeReq, fakeRes, () => {});
    finishHandler?.();

    const body = await register.metrics();
    expect(body).toContain('http_request_duration_seconds_count{method="GET",route="/api/assistants/",status_code="200"} 1');
  });

  it('labels an unmatched request (no req.route) as "unmatched" rather than the raw path, to avoid cardinality explosion', async () => {
    const { register, requestTimingMiddleware } = createMetrics({
      gitHash: 'abc123',
      generationRegistry: createGenerationRegistry(),
    });

    const fakeReq = { method: 'GET', baseUrl: '', route: undefined } as unknown as Parameters<
      typeof requestTimingMiddleware
    >[0];
    let finishHandler: (() => void) | undefined;
    const fakeRes = {
      statusCode: 404,
      on: (event: string, handler: () => void) => {
        if (event === 'finish') finishHandler = handler;
      },
    } as unknown as Parameters<typeof requestTimingMiddleware>[1];

    requestTimingMiddleware(fakeReq, fakeRes, () => {});
    finishHandler?.();

    const body = await register.metrics();
    expect(body).toContain('http_request_duration_seconds_count{method="GET",route="unmatched",status_code="404"} 1');
  });

  it('exposes Node.js default process metrics (CPU/memory/event loop)', async () => {
    const { register } = createMetrics({ gitHash: 'abc123', generationRegistry: createGenerationRegistry() });
    const body = await register.metrics();
    expect(body).toContain('process_cpu_user_seconds_total');
  });
});
