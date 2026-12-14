import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { testEnv } from '../test/testEnv.js';

/** Captures every line a pino logger writes, parsed back from JSON. */
function captureLines() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, callback) {
      for (const raw of chunk.toString('utf8').split('\n')) {
        if (raw.trim().length > 0) {
          lines.push(JSON.parse(raw) as Record<string, unknown>);
        }
      }
      callback();
    },
  });
  return { stream, lines };
}

describe('createLogger', () => {
  it('redacts conversation content, system prompts, and member emails wherever they appear, at any nesting depth', () => {
    const { stream, lines } = captureLines();
    const logger = createLogger(testEnv({ LOG_LEVEL: 'info' }), stream);

    logger.info({
      content: 'top-level message body',
      user: { email: 'member@dgta.example' },
      assistant: { systemPrompt: 'top secret instructions' },
      req: {
        headers: { cookie: 'session=abc', authorization: 'Bearer xyz' },
        remoteAddress: '203.0.113.42',
        remotePort: 54321,
      },
    });

    expect(lines).toHaveLength(1);
    const serialized = JSON.stringify(lines[0]);
    expect(serialized).not.toContain('top-level message body');
    expect(serialized).not.toContain('member@dgta.example');
    expect(serialized).not.toContain('top secret instructions');
    expect(serialized).not.toContain('session=abc');
    expect(serialized).not.toContain('Bearer xyz');
    expect(serialized).not.toContain('203.0.113.42');
  });

  it('redacts req.remoteAddress — pino-http\'s default request serializer attaches the raw client IP there at the default log level', () => {
    const { stream, lines } = captureLines();
    const logger = createLogger(testEnv({ LOG_LEVEL: 'info' }), stream);
    logger.info({ req: { remoteAddress: '198.51.100.7', remotePort: 443 } }, 'request handled');
    const serialized = JSON.stringify(lines[0]);
    expect(serialized).not.toContain('198.51.100.7');
  });

  it('logs normal fields unredacted', () => {
    const { stream, lines } = captureLines();
    const logger = createLogger(testEnv({ LOG_LEVEL: 'info' }), stream);
    logger.info({ requestId: 'req-123' }, 'handled request');
    expect(JSON.stringify(lines[0])).toContain('req-123');
  });

  it('uses the configured LOG_LEVEL', () => {
    const { stream, lines } = captureLines();
    const logger = createLogger(testEnv({ LOG_LEVEL: 'warn' }), stream);
    logger.info({}, 'should be suppressed below warn');
    logger.warn({}, 'should appear');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['msg']).toBe('should appear');
  });
});
