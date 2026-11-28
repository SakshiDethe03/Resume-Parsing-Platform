import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import { TOPICS, buildEventEnvelope } from '@resume-platform/contracts';
import {
  LlmExtractionError,
  MockLlmProvider,
  ResumeLlmExtractor,
  type LlmProvider,
} from '@resume-platform/llm';
import { InMemoryQueueClient } from '@resume-platform/queue';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createAiExtractHealthApp } from '../app.js';
import { AiExtractProcessor } from '../processor.js';
import { InMemoryTokenBucketRateLimiter } from '../rate-limiter.js';
import { InMemoryAiExtractRepository } from '../repository.js';
import { InMemoryTextBlobReader } from '../text-store.js';

const CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '11111111-1111-4111-8111-111111111111';

function createSilentLogger() {
  return createLogger({
    service: 'ai-extract-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
}

describe('ai-extract-service', () => {
  it('extracts structured JSON in mock mode, tracks tokens, and emits resume.parsed', async () => {
    const repository = new InMemoryAiExtractRepository();
    const textReader = new InMemoryTextBlobReader();
    const queue = new InMemoryQueueClient();
    const extractor = new ResumeLlmExtractor({
      provider: new MockLlmProvider(),
      primaryModel: 'google/gemini-2.0-flash-001',
    });

    const resumeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const rawTextRef = 'gs://raw-resumes/clients/c/extracted-text/h1.txt';
    textReader.blobs.set(
      rawTextRef,
      'Alice Johnson - Senior Fullstack Engineer\nalice.johnson@example.com\n5 years experience with TypeScript, React, PostgreSQL.',
    );
    repository.resumes.set(resumeId, {
      id: resumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'TEXT_EXTRACTED',
    });

    const processor = new AiExtractProcessor({
      logger: createSilentLogger(),
      repository,
      textReader,
      extractor,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
    });

    await processor.handleTextExtracted(
      buildEventEnvelope(TOPICS.RESUME_TEXT_EXTRACTED, {
        resumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        contentHash: 'a'.repeat(64),
        rawTextRef,
        charCount: 120,
        extractionMethod: 'pdf',
        deduped: false,
      }),
    );

    expect(repository.resumes.get(resumeId)?.status).toBe('PARSED');
    const saved = repository.parsedResumes.get(resumeId);
    expect(saved?.parsedData.candidate.email).toBe('alice.johnson@example.com');
    expect(saved?.tokensIn).toBeGreaterThan(0);

    const parsedEvents = queue.published.get(TOPICS.RESUME_PARSED) ?? [];
    expect(parsedEvents).toHaveLength(1);
    if (parsedEvents[0]?.eventType === TOPICS.RESUME_PARSED) {
      expect(parsedEvents[0].payload.needsReview).toBe(false);
    }
  });

  it('routes resumes missing candidate.email to NEEDS_REVIEW', async () => {
    const repository = new InMemoryAiExtractRepository();
    const textReader = new InMemoryTextBlobReader();
    const queue = new InMemoryQueueClient();
    const extractor = new ResumeLlmExtractor({
      provider: new MockLlmProvider(),
      primaryModel: 'google/gemini-2.0-flash-001',
    });

    const resumeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const rawTextRef = 'gs://raw-resumes/clients/c/extracted-text/h2.txt';
    textReader.blobs.set(
      rawTextRef,
      'NoEmail Candidate - DevOps Engineer\n4 years experience with Docker, Kubernetes, Terraform.',
    );
    repository.resumes.set(resumeId, {
      id: resumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'TEXT_EXTRACTED',
    });

    const processor = new AiExtractProcessor({
      logger: createSilentLogger(),
      repository,
      textReader,
      extractor,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
    });

    await processor.handleTextExtracted(
      buildEventEnvelope(TOPICS.RESUME_TEXT_EXTRACTED, {
        resumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        contentHash: 'b'.repeat(64),
        rawTextRef,
        charCount: 90,
        extractionMethod: 'docx',
        deduped: false,
      }),
    );

    expect(repository.resumes.get(resumeId)?.status).toBe('NEEDS_REVIEW');
    const parsedEvents = queue.published.get(TOPICS.RESUME_PARSED) ?? [];
    expect(parsedEvents).toHaveLength(1);
    if (parsedEvents[0]?.eventType === TOPICS.RESUME_PARSED) {
      expect(parsedEvents[0].payload.needsReview).toBe(true);
      expect(parsedEvents[0].payload.reviewReasons).toContain('MISSING_EMAIL');
    }
  });

  it('records FAILED_EXTRACT and emits resume.failed on non-retryable schema errors', async () => {
    const repository = new InMemoryAiExtractRepository();
    const textReader = new InMemoryTextBlobReader();
    const queue = new InMemoryQueueClient();

    const failingProvider: LlmProvider = {
      complete: async () => {
        throw new LlmExtractionError('invalid schema after repair', {
          code: 'SCHEMA_VALIDATION_FAILED',
          retryable: false,
        });
      },
    };
    const extractor = new ResumeLlmExtractor({
      provider: failingProvider,
      primaryModel: 'google/gemini-2.0-flash-001',
    });

    const resumeId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const rawTextRef = 'gs://raw-resumes/clients/c/extracted-text/h3.txt';
    textReader.blobs.set(rawTextRef, 'Corrupt text');
    repository.resumes.set(resumeId, {
      id: resumeId,
      batchId: BATCH_ID,
      clientId: CLIENT_ID,
      status: 'TEXT_EXTRACTED',
    });

    const processor = new AiExtractProcessor({
      logger: createSilentLogger(),
      repository,
      textReader,
      extractor,
      rateLimiter: new InMemoryTokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
      queue,
    });

    await processor.handleTextExtracted(
      buildEventEnvelope(TOPICS.RESUME_TEXT_EXTRACTED, {
        resumeId,
        batchId: BATCH_ID,
        clientId: CLIENT_ID,
        contentHash: 'c'.repeat(64),
        rawTextRef,
        charCount: 12,
        extractionMethod: 'pdf',
        deduped: false,
      }),
    );

    expect(repository.resumes.get(resumeId)?.status).toBe('FAILED_EXTRACT');
    const failed = queue.published.get(TOPICS.RESUME_FAILED) ?? [];
    expect(failed).toHaveLength(1);
    if (failed[0]?.eventType === TOPICS.RESUME_FAILED) {
      expect(failed[0].payload.stage).toBe('AI_EXTRACT');
      expect(failed[0].payload.retryable).toBe(false);
    }
  });

  it('enforces token-bucket backpressure and serves health probes', async () => {
    const limiter = new InMemoryTokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 });
    const first = await limiter.acquire('openrouter:global');
    const second = await limiter.acquire('openrouter:global');
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBeGreaterThan(0);

    const app = createAiExtractHealthApp({
      repository: new InMemoryAiExtractRepository(),
      queue: new InMemoryQueueClient(),
    });
    const health = await request(app).get('/healthz');
    const ready = await request(app).get('/readyz');
    expect(health.status).toBe(200);
    expect(ready.status).toBe(200);
  });
});
