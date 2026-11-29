import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import { TOPICS, buildEventEnvelope } from '@resume-platform/contracts';
import { InMemoryQueueClient } from '@resume-platform/queue';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createStatusApp } from '../app.js';
import { InMemoryBatchEventBroadcaster } from '../broadcaster.js';
import { InMemoryStatusRepository } from '../repository.js';

const CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '11111111-1111-4111-8111-111111111111';

function createSilentLogger() {
  return createLogger({
    service: 'status-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
}

describe('status-service', () => {
  it('serves batch summaries, filtered resume lists, manual email fixes, DLQ retries, and masked settings', async () => {
    const repository = new InMemoryStatusRepository();
    const broadcaster = new InMemoryBatchEventBroadcaster();
    const queue = new InMemoryQueueClient();
    const retriedDeliveryIds: string[] = [];

    repository.settings.set(CLIENT_ID, {
      name: 'Local Dev Client',
      evaloraApiKey: 'evk_live_1234567890abcd',
      defaults: {
        sector: 'Technology',
        roleTitle: 'Backend Engineer',
        templateId: 'tpl-1',
        delivery: 'email',
        language: 'en',
        durationMinutes: 30,
      },
    });

    repository.batches.set(BATCH_ID, {
      id: BATCH_ID,
      clientId: CLIENT_ID,
      sector: 'Technology',
      roleTitle: 'Backend Engineer',
      templateId: 'tpl-1',
      delivery: 'email',
      settings: { language: 'en', durationMinutes: 30 },
      status: 'PROCESSING',
      totalFiles: 2,
      counts: { NEEDS_REVIEW: 1, FAILED_PARSE: 1 },
      tokensIn: 250,
      tokensOut: 140,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const reviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    repository.resumes.set(reviewId, {
      id: reviewId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      fileKey: 'clients/c/b/a.pdf',
      fileName: 'alice.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12000,
      contentHash: 'a'.repeat(64),
      status: 'NEEDS_REVIEW',
      errorCode: 'MISSING_EMAIL',
      attempts: 1,
      candidateName: 'Alice Candidate',
      candidateEmail: null,
      confidence: 0.78,
      model: 'google/gemini-2.0-flash-001',
      rawTextRef: 'gs://raw-resumes/a.txt',
      parsedData: {
        candidate: { name: 'Alice Candidate', email: null },
        resume: {
          headline: 'Engineer',
          yearsExperience: 4,
          summary: 'Experienced',
          skills: ['TypeScript'],
          experience: [],
          education: [],
          projects: [],
          certifications: [],
        },
      },
      delivery: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const failedParseId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    repository.resumes.set(failedParseId, {
      id: failedParseId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      fileKey: 'clients/c/b/b.pdf',
      fileName: 'bob-scan.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 8000,
      contentHash: null,
      status: 'FAILED_PARSE',
      errorCode: 'EMPTY_TEXT',
      attempts: 1,
      candidateName: null,
      candidateEmail: null,
      confidence: null,
      model: null,
      rawTextRef: null,
      parsedData: null,
      delivery: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const app = createStatusApp({
      logger: createSilentLogger(),
      repository,
      broadcaster,
      queue,
      triggerDeliveryRetry: async (id) => {
        retriedDeliveryIds.push(id);
      },
    });

    const summaryRes = await request(app)
      .get(`/v1/batches/${BATCH_ID}/summary`)
      .set('x-client-id', CLIENT_ID);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.tokensIn).toBe(250);

    const listRes = await request(app)
      .get(`/v1/batches/${BATCH_ID}/resumes?status=NEEDS_REVIEW&q=alice`)
      .set('x-client-id', CLIENT_ID);
    expect(listRes.status).toBe(200);
    expect(listRes.body.total).toBe(1);

    // Fix missing email & auto-trigger delivery
    const patchRes = await request(app)
      .patch(`/v1/resumes/${reviewId}`)
      .set('x-client-id', CLIENT_ID)
      .send({
        parsedData: {
          candidate: { name: 'Alice Candidate', email: 'alice@example.com' },
          resume: {
            headline: 'Engineer',
            yearsExperience: 4,
            summary: 'Experienced',
            skills: ['TypeScript'],
            experience: [],
            education: [],
            projects: [],
            certifications: [],
          },
        },
        deliverNow: true,
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.status).toBe('PARSED');
    expect(patchRes.body.deliveryTriggered).toBe(true);
    expect(retriedDeliveryIds).toEqual([reviewId]);

    // Failures list + bulk retry
    const failRes = await request(app).get('/v1/failures').set('x-client-id', CLIENT_ID);
    expect(failRes.status).toBe(200);
    expect(failRes.body.total).toBe(1);

    const retryRes = await request(app)
      .post('/v1/failures/retry')
      .set('x-client-id', CLIENT_ID)
      .send({ resumeIds: [failedParseId] });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.results[0]).toEqual({ resumeId: failedParseId, action: 'requeued_parse' });
    expect(queue.published.get(TOPICS.RESUME_UPLOADED)).toHaveLength(1);

    // Settings masked read & update
    const getSettings = await request(app).get('/v1/settings').set('x-client-id', CLIENT_ID);
    expect(getSettings.status).toBe(200);
    expect(getSettings.body.evaloraApiKeyMasked).toMatch(/^\*+abcd$/);

    const putSettings = await request(app)
      .put('/v1/settings')
      .set('x-client-id', CLIENT_ID)
      .send({ defaults: { roleTitle: 'Platform Engineer' } });
    expect(putSettings.status).toBe(200);
    expect(putSettings.body.defaults.roleTitle).toBe('Platform Engineer');

    // Broadcaster emits updates to subscribers
    const received: string[] = [];
    const unsub = broadcaster.subscribe(BATCH_ID, (msg) => received.push(msg.eventType));
    const ev = buildEventEnvelope(TOPICS.RESUME_DELIVERED, {
      resumeId: reviewId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      externalRef: reviewId,
      evaloraStatus: 201,
      deliveredAt: new Date().toISOString(),
    });
    const snap = await repository.recordEvent(ev);
    await broadcaster.publish({
      batchId: BATCH_ID,
      eventType: ev.eventType,
      resumeId: reviewId,
      occurredAt: ev.occurredAt,
      counts: snap.counts,
      totalFiles: snap.totalFiles,
    });
    unsub();
    expect(received).toEqual([TOPICS.RESUME_DELIVERED]);
  });
});
