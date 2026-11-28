import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '@resume-platform/config';
import {
  EvaloraInterviewContentPayloadSchema,
  type EvaloraInterviewContentPayload,
} from '@resume-platform/contracts';
import express, { type Express, type Request, type Response } from 'express';
import helmet from 'helmet';

export interface MockEvaloraOptions {
  logger?: Logger;
  expectedApiKey?: string;
  latencyMs?: number;
  failRate?: number;
  rateLimitRps?: number;
}

export interface StoredEvaloraRecord {
  interviewId: string;
  receivedAt: string;
  payload: EvaloraInterviewContentPayload;
}

/**
 * Local/load-test Mock Evalora Core API implementing POST /integration/interview-content
 * with schema validation, externalRef idempotency, optional latency, rate-limit, and 503 injection.
 */
export function createMockEvaloraApp(options: MockEvaloraOptions = {}): Express {
  const app = express();
  const recordsByExternalRef = new Map<string, StoredEvaloraRecord>();

  let bucketTokens = options.rateLimitRps ?? Number.POSITIVE_INFINITY;
  let lastRefillMs = Date.now();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'mock-evalora' });
  });

  app.get('/_mock/deliveries', (_req: Request, res: Response) => {
    res.status(200).json({
      count: recordsByExternalRef.size,
      items: Array.from(recordsByExternalRef.values()),
    });
  });

  app.post('/_mock/reset', (_req: Request, res: Response) => {
    recordsByExternalRef.clear();
    res.status(200).json({ reset: true });
  });

  app.post('/integration/interview-content', async (req: Request, res: Response) => {
    if (options.expectedApiKey) {
      const authHeader = req.header('authorization') ?? '';
      const apiKeyHeader = req.header('x-api-key') ?? '';
      const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';
      if (bearerToken !== options.expectedApiKey && apiKeyHeader !== options.expectedApiKey) {
        res.status(401).json({ error: 'Unauthorized Evalora API key' });
        return;
      }
    }

    if (options.latencyMs && options.latencyMs > 0) {
      await delay(options.latencyMs);
    }

    if (options.rateLimitRps && Number.isFinite(options.rateLimitRps)) {
      const now = Date.now();
      const elapsedSec = Math.max(0, (now - lastRefillMs) / 1000);
      bucketTokens = Math.min(options.rateLimitRps, bucketTokens + elapsedSec * options.rateLimitRps);
      lastRefillMs = now;

      if (bucketTokens < 1) {
        res.setHeader('Retry-After', '1');
        res.status(429).json({ error: 'Mock Evalora rate limit exceeded' });
        return;
      }
      bucketTokens -= 1;
    }

    if (options.failRate && options.failRate > 0 && Math.random() < options.failRate) {
      res.status(503).json({ error: 'Mock Evalora transient upstream failure' });
      return;
    }

    const parsed = EvaloraInterviewContentPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid interview-content payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const payload = parsed.data;
    const existing = recordsByExternalRef.get(payload.externalRef);
    if (existing) {
      res.status(200).json({
        id: existing.interviewId,
        externalRef: payload.externalRef,
        deduplicated: true,
        status: 'accepted',
      });
      return;
    }

    const record: StoredEvaloraRecord = {
      interviewId: randomUUID(),
      receivedAt: new Date().toISOString(),
      payload,
    };
    recordsByExternalRef.set(payload.externalRef, record);

    options.logger?.debug(
      { externalRef: payload.externalRef, interviewId: record.interviewId },
      'mock Evalora accepted interview-content',
    );

    res.status(201).json({
      id: record.interviewId,
      externalRef: payload.externalRef,
      deduplicated: false,
      status: 'created',
    });
  });

  return app;
}
