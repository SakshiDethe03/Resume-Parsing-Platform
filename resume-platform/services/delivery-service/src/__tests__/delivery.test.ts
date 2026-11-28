import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import { TOPICS, buildEventEnvelope, type ParsedResumePayload } from '@resume-platform/contracts';
import { InMemoryQueueClient } from '@resume-platform/queue';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeliveryApp } from '../app.js';
import { EvaloraDeliveryError, UndiciEvaloraClient, type EvaloraClient } from '../evalora-client.js';
import { createMockEvaloraApp } from '../mock-evalora.js';
import { DeliveryProcessor } from '../processor.js';
import { InMemoryTokenBucketRateLimiter } from '../rate-limiter.js';
import { InMemoryDeliveryRepository } from '../repository.js';

const CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '11111111-1111-4111-8111-111111111111';

function createSilentLogger() {
  return createLogger({
    service: 'delivery-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
}

function makeParsedData(email: string | null): ParsedResumePayload {
  return {
    candidate: {
      name: 'Priya Sharma',
      email,
    },
    resume: {
      headline: 'Backend Engineer',
      yearsExperience: 4,
      summary: 'Node.js and TypeScript engineer',
      skills: ['TypeScript', 'Node.js', 'PostgreSQL'],
      experience: [
        {
          company: 'Acme',
          role: 'SWE',
          start: '2022-01',
          end: 'Present',
          highlights: ['Scaled APIs'],
        },
      ],
      education: [{ institution: 'IIT', degree: 'B.Tech', field: 'CS', endYear: 2022 }],
      projects: [],
      certifications: [],
    },
    confidence: 0.94,
  };
}

describe('delivery-service & mock-evalora', () => {
  let mockServer: ReturnType<ReturnType<typeof createMockEvaloraApp>['listen']>;
  let mockBaseUrl = '';

  beforeAll(async () => {
    const mockApp = createMockEvaloraApp({
      expectedApiKey: 'secret-evalora-key',
    });
    await new Promise<void>((resolve) => {
      mockServer = mockApp.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address() as AddressInfo;
        mockBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      mockServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('delivers parsed resume to mock Evalora HTTP server and deduplicates on externalRef', async () => {
    await request(mockBaseUrl).post('/_mock/reset');

    const repository = new InMemoryDeliveryRepository();
    const queue = new InMemoryQueueClient();
    const evaloraClient = new UndiciEvaloraClient({
      baseUrl: mockBaseUrl,
      defaultApiKey: 'secret-evalora-key',
    });

    const resumeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const parsedData = makeParsedData('priya@example.com');
    repository.contexts.set(resumeId, {
      resumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'PARSED',
      evaloraApiKeyRef: 'secret-evalora-key',
      batchConfig: {
        sector: 'Technology',
        roleTitle: 'Backend Engineer',
        templateId: 'tpl-swe',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      },
      parsedData,
      alreadyDelivered: false,
    });

    const processor = new DeliveryProcessor({
      logger: createSilentLogger(),
      repository,
      evaloraClient,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 20, refillPerSecond: 20 }),
      queue,
      baseBackoffMs: 10,
    });

    await processor.handleResumeParsed(
      buildEventEnvelope(TOPICS.RESUME_PARSED, {
        resumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        parsedData,
        model: 'google/gemini-2.0-flash-001',
        tokensIn: 100,
        tokensOut: 80,
        confidence: 0.94,
        schemaVersion: '1.0.0',
        needsReview: false,
        reviewReasons: [],
      }),
    );

    expect(repository.contexts.get(resumeId)?.status).toBe('DELIVERED');
    const deliveredEvents = queue.published.get(TOPICS.RESUME_DELIVERED) ?? [];
    expect(deliveredEvents).toHaveLength(1);

    // Direct call to mock Evalora with same externalRef returns 200 deduplicated: true
    const dupRes = await evaloraClient.deliver({
      kind: 'resume',
      sector: 'Technology',
      roleTitle: 'Backend Engineer',
      templateId: 'tpl-swe',
      delivery: 'email',
      externalRef: resumeId,
      settings: { language: 'en', durationMinutes: 30 },
      candidate: { name: 'Priya Sharma', email: 'priya@example.com' },
      resume: parsedData.resume,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(JSON.parse(dupRes.body).deduplicated).toBe(true);

    const mockList = await request(mockBaseUrl).get('/_mock/deliveries');
    expect(mockList.status).toBe(200);
    expect(mockList.body.count).toBe(1);

    await evaloraClient.close();
  });

  it('skips NEEDS_REVIEW automatically and delivers via internal retry once email is added', async () => {
    await request(mockBaseUrl).post('/_mock/reset');

    const repository = new InMemoryDeliveryRepository();
    const queue = new InMemoryQueueClient();
    const evaloraClient = new UndiciEvaloraClient({
      baseUrl: mockBaseUrl,
      defaultApiKey: 'secret-evalora-key',
    });

    const resumeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const noEmailParsed = makeParsedData(null);
    repository.contexts.set(resumeId, {
      resumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'NEEDS_REVIEW',
      evaloraApiKeyRef: 'secret-evalora-key',
      batchConfig: {
        sector: 'Technology',
        roleTitle: 'Backend Engineer',
        templateId: 'tpl-swe',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      },
      parsedData: noEmailParsed,
      alreadyDelivered: false,
    });

    const processor = new DeliveryProcessor({
      logger: createSilentLogger(),
      repository,
      evaloraClient,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 20, refillPerSecond: 20 }),
      queue,
      baseBackoffMs: 10,
    });

    await processor.handleResumeParsed(
      buildEventEnvelope(TOPICS.RESUME_PARSED, {
        resumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        parsedData: noEmailParsed,
        model: 'google/gemini-2.0-flash-001',
        tokensIn: 100,
        tokensOut: 80,
        confidence: 0.78,
        schemaVersion: '1.0.0',
        needsReview: true,
        reviewReasons: ['MISSING_EMAIL'],
      }),
    );

    const beforeFix = await request(mockBaseUrl).get('/_mock/deliveries');
    expect(beforeFix.body.count).toBe(0);

    // Operator fixes email and invokes internal retry endpoint
    repository.contexts.get(resumeId)!.parsedData = makeParsedData('fixed.priya@example.com');
    const app = createDeliveryApp({
      logger: createSilentLogger(),
      repository,
      processor,
      queue,
    });

    const retryRes = await request(app).post(`/internal/deliveries/${resumeId}/retry`).send();
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.status).toBe('DELIVERED');
    expect(repository.contexts.get(resumeId)?.status).toBe('DELIVERED');

    await evaloraClient.close();
  });

  it('retries transient 503 errors with backoff and records non-retryable 401 failures', async () => {
    const repository = new InMemoryDeliveryRepository();
    const queue = new InMemoryQueueClient();

    let attempts = 0;
    const flakyClient: EvaloraClient = {
      deliver: async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new EvaloraDeliveryError('upstream 503', {
            statusCode: 503,
            code: 'EVALORA_HTTP_503',
            retryable: true,
          });
        }
        return { statusCode: 201, body: '{"status":"created"}' };
      },
      close: async () => {},
    };

    const okId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    repository.contexts.set(okId, {
      resumeId: okId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'PARSED',
      evaloraApiKeyRef: 'key',
      batchConfig: {
        sector: 'Tech',
        roleTitle: 'SWE',
        templateId: 'tpl-1',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      },
      parsedData: makeParsedData('ok@example.com'),
      alreadyDelivered: false,
    });

    const processor = new DeliveryProcessor({
      logger: createSilentLogger(),
      repository,
      evaloraClient: flakyClient,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
      maxInlineAttempts: 3,
      baseBackoffMs: 5,
    });

    const outcome = await processor.deliverResume(okId);
    expect(outcome.status).toBe('DELIVERED');
    expect(attempts).toBe(2);

    // Non-retryable 401 with bad API key against real Mock Evalora server
    const badKeyClient = new UndiciEvaloraClient({
      baseUrl: mockBaseUrl,
      defaultApiKey: 'wrong-key',
    });
    const failId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    repository.contexts.set(failId, {
      resumeId: failId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'PARSED',
      evaloraApiKeyRef: 'wrong-key',
      batchConfig: {
        sector: 'Tech',
        roleTitle: 'SWE',
        templateId: 'tpl-1',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      },
      parsedData: makeParsedData('fail@example.com'),
      alreadyDelivered: false,
    });

    const failProcessor = new DeliveryProcessor({
      logger: createSilentLogger(),
      repository,
      evaloraClient: badKeyClient,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
      baseBackoffMs: 5,
    });

    const failOutcome = await failProcessor.deliverResume(failId);
    expect(failOutcome).toEqual({
      status: 'FAILED_NON_RETRYABLE',
      errorCode: 'EVALORA_HTTP_401',
    });
    expect(repository.contexts.get(failId)?.status).toBe('FAILED_DELIVERY');
    const failedEvents = queue.published.get(TOPICS.RESUME_FAILED) ?? [];
    expect(failedEvents).toHaveLength(1);

    await badKeyClient.close();
  });

  it('serves /healthz and /readyz on delivery-service', async () => {
    const repository = new InMemoryDeliveryRepository();
    const queue = new InMemoryQueueClient();
    const processor = new DeliveryProcessor({
      logger: createSilentLogger(),
      repository,
      evaloraClient: { deliver: async () => ({ statusCode: 201, body: '{}' }), close: async () => {} },
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
    });
    const app = createDeliveryApp({ logger: createSilentLogger(), repository, processor, queue });

    const health = await request(app).get('/healthz');
    const ready = await request(app).get('/readyz');
    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
  });
});
