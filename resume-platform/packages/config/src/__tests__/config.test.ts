import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger, initTelemetry, loadEnv } from '../index.js';

describe('@resume-platform/config', () => {
  it('loads default env values and validates extra schema fields', () => {
    const env = loadEnv(
      {
        LLM_MOCK_MODE: z.string().default('true'),
      },
      {
        SERVICE_NAME: 'ingest-service',
        PORT: '4001',
        OTEL_ENABLED: 'false',
      },
    );

    expect(env.SERVICE_NAME).toBe('ingest-service');
    expect(env.PORT).toBe(4001);
    expect(env.OTEL_ENABLED).toBe(false);
    expect(env.LLM_MOCK_MODE).toBe('true');
  });

  it('throws clear validation error on invalid env variables', () => {
    expect(() =>
      loadEnv(undefined, {
        PORT: 'not-a-port',
      }),
    ).toThrow(/Invalid environment configuration:.*PORT/);
  });

  it('redacts sensitive fields and formats GCP severity in logger output', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });

    const logger = createLogger({
      service: 'gateway',
      level: 'info',
      destination,
    });

    logger.info({ apiKey: 'secret-123', resumeId: 'res-1' }, 'request handled');

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry.severity).toBe('INFO');
    expect(entry.service).toBe('gateway');
    expect(entry.resumeId).toBe('res-1');
    expect(entry.apiKey).toBe('[REDACTED]');
  });

  it('returns a safe no-op handle when OpenTelemetry is disabled', async () => {
    const handle = await initTelemetry({
      serviceName: 'test-service',
      enabled: false,
    });
    expect(handle.enabled).toBe(false);
    await expect(handle.shutdown()).resolves.toBeUndefined();
  });
});
