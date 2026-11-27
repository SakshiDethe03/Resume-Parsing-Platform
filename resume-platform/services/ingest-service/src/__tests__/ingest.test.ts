import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import { MAX_UPLOAD_URLS_PER_REQUEST, TOPICS } from '@resume-platform/contracts';
import { InMemoryQueueClient } from '@resume-platform/queue';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createIngestApp } from '../app.js';
import { InMemoryIngestRepository } from '../repository.js';
import { GcsStorageUrlProvider } from '../storage.js';

const CLIENT_ID = '00000000-0000-4000-8000-000000000001';

function createTestHarness() {
  const logger = createLogger({
    service: 'ingest-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
  const repository = new InMemoryIngestRepository();
  const queue = new InMemoryQueueClient();
  const storage = new GcsStorageUrlProvider({
    bucketName: 'raw-resumes',
    projectId: 'resume-platform-local',
    emulatorHost: 'http://localhost:4443',
  });

  const app = createIngestApp({ logger, repository, storage, queue });
  return { app, repository, queue };
}

describe('ingest-service', () => {
  it('creates a batch, issues signed URLs, detects early dedupes, and emits resume.uploaded events idempotently', async () => {
    const { app, repository, queue } = createTestHarness();

    const batchRes = await request(app)
      .post('/v1/batches')
      .set('x-client-id', CLIENT_ID)
      .send({
        sector: 'Technology',
        roleTitle: 'Backend Engineer',
        templateId: 'tpl-backend-1',
        delivery: 'email',
        settings: { language: 'en', durationMinutes: 30 },
      });

    expect(batchRes.status).toBe(201);
    const batchId = batchRes.body.id as string;

    const hashA = 'a'.repeat(64);
    const uploadRes = await request(app)
      .post(`/v1/batches/${batchId}/uploads`)
      .set('x-client-id', CLIENT_ID)
      .send({
        files: [
          {
            clientFileId: 'c1',
            fileName: 'alice resume.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 12000,
            contentHash: hashA,
          },
          {
            clientFileId: 'c2',
            fileName: 'bob.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            sizeBytes: 24000,
          },
        ],
      });

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.items).toHaveLength(2);
    expect(uploadRes.body.items[0].uploadUrl).toContain('http://localhost:4443/upload/storage/v1/b/raw-resumes/o');
    expect(uploadRes.body.items[0].deduped).toBe(false);

    const firstResumeId = uploadRes.body.items[0].resumeId as string;
    const secondFileKey = uploadRes.body.items[1].fileKey as string;

    // Complete first resume via explicit complete endpoint
    const completeRes = await request(app)
      .post(`/v1/batches/${batchId}/uploads/complete`)
      .set('x-client-id', CLIENT_ID)
      .send({
        items: [{ resumeId: firstResumeId, contentHash: hashA }],
      });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.accepted).toBe(1);

    // Repeating complete is idempotent (0 newly accepted)
    const duplicateCompleteRes = await request(app)
      .post(`/v1/batches/${batchId}/uploads/complete`)
      .set('x-client-id', CLIENT_ID)
      .send({
        items: [{ resumeId: firstResumeId }],
      });
    expect(duplicateCompleteRes.status).toBe(200);
    expect(duplicateCompleteRes.body.accepted).toBe(0);

    // Complete second resume via GCS OBJECT_FINALIZE push notification
    const gcsPayload = Buffer.from(
      JSON.stringify({ bucket: 'raw-resumes', name: secondFileKey, size: '24500' }),
      'utf8',
    ).toString('base64');

    const gcsNotifyRes = await request(app)
      .post('/internal/gcs/notify')
      .send({
        message: {
          data: gcsPayload,
          attributes: { eventType: 'OBJECT_FINALIZE' },
        },
      });
    expect(gcsNotifyRes.status).toBe(200);
    expect(gcsNotifyRes.body.processed).toBe(true);

    const emitted = queue.published.get(TOPICS.RESUME_UPLOADED) ?? [];
    expect(emitted).toHaveLength(2);
    expect(repository.events).toHaveLength(2);

    // Simulate first resume already PARSED, then request new upload with same hash -> deduped: true
    const storedFirst = repository.resumes.get(firstResumeId);
    if (storedFirst) {
      storedFirst.status = 'PARSED';
    }
    const dedupeCheckRes = await request(app)
      .post(`/v1/batches/${batchId}/uploads`)
      .set('x-client-id', CLIENT_ID)
      .send({
        files: [
          {
            clientFileId: 'c3',
            fileName: 'alice-copy.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 12000,
            contentHash: hashA,
          },
        ],
      });
    expect(dedupeCheckRes.status).toBe(201);
    expect(dedupeCheckRes.body.items[0].deduped).toBe(true);
  });

  it('rejects upload URL batches larger than 500 items', async () => {
    const { app } = createTestHarness();
    const batchRes = await request(app)
      .post('/v1/batches')
      .set('x-client-id', CLIENT_ID)
      .send({
        sector: 'Finance',
        roleTitle: 'Analyst',
        templateId: 'tpl-1',
      });

    const batchId = batchRes.body.id as string;
    const files = Array.from({ length: MAX_UPLOAD_URLS_PER_REQUEST + 1 }, (_, i) => ({
      clientFileId: `file-${i}`,
      fileName: `r-${i}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 1000,
    }));

    const res = await request(app)
      .post(`/v1/batches/${batchId}/uploads`)
      .set('x-client-id', CLIENT_ID)
      .send({ files });

    expect(res.status).toBe(400);
  });

  it('reports healthz and readyz status', async () => {
    const { app } = createTestHarness();
    const health = await request(app).get('/healthz');
    const ready = await request(app).get('/readyz');

    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ database: true, queue: true });
  });
});
