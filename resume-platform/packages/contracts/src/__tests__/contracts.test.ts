import { describe, expect, it } from 'vitest';
import {
  MAX_UPLOAD_URLS_PER_REQUEST,
  ParsedResumePayloadSchema,
  PlatformEventSchema,
  RequestUploadUrlsRequestSchema,
  TOPICS,
  buildEventEnvelope,
  canTransitionResumeStatus,
  dlqTopic,
} from '../index.js';

describe('@resume-platform/contracts', () => {
  it('enforces valid state machine transitions and prevents regressions', () => {
    expect(canTransitionResumeStatus('PENDING_UPLOAD', 'UPLOADED')).toBe(true);
    expect(canTransitionResumeStatus('UPLOADED', 'TEXT_EXTRACTED')).toBe(true);
    expect(canTransitionResumeStatus('TEXT_EXTRACTED', 'PARSED')).toBe(true);
    expect(canTransitionResumeStatus('PARSED', 'DELIVERED')).toBe(true);
    expect(canTransitionResumeStatus('DELIVERED', 'PARSED')).toBe(false);
    expect(canTransitionResumeStatus('PARSED', 'PENDING_UPLOAD')).toBe(false);
  });

  it('caps signed upload URL requests at 500 items', () => {
    const file = {
      clientFileId: 'f1',
      fileName: 'resume.pdf',
      mimeType: 'application/pdf' as const,
      sizeBytes: 1024,
    };

    const valid = RequestUploadUrlsRequestSchema.safeParse({
      files: Array.from({ length: MAX_UPLOAD_URLS_PER_REQUEST }, (_, i) => ({
        ...file,
        clientFileId: `f-${i}`,
      })),
    });
    expect(valid.success).toBe(true);

    const tooMany = RequestUploadUrlsRequestSchema.safeParse({
      files: Array.from({ length: MAX_UPLOAD_URLS_PER_REQUEST + 1 }, (_, i) => ({
        ...file,
        clientFileId: `f-${i}`,
      })),
    });
    expect(tooMany.success).toBe(false);
  });

  it('validates discriminated union platform events and DLQ naming', () => {
    const envelope = buildEventEnvelope(TOPICS.RESUME_UPLOADED, {
      resumeId: '11111111-1111-4111-8111-111111111111',
      batchId: '22222222-2222-4222-8222-222222222222',
      clientId: '33333333-3333-4333-8333-333333333333',
      fileKey: 'raw-resumes/b/r.pdf',
      fileName: 'alice.pdf',
      mimeType: 'application/pdf' as const,
      sizeBytes: 20480,
    });

    const parsed = PlatformEventSchema.parse(envelope);
    expect(parsed.eventType).toBe('resume.uploaded');
    expect(dlqTopic(TOPICS.RESUME_UPLOADED)).toBe('resume.uploaded.dlq');
  });

  it('normalizes candidate phone to digits only and coerces yearsExperience to numeric', () => {
    const parsed = ParsedResumePayloadSchema.parse({
      candidate: {
        name: 'Alice',
        email: 'alice@example.com',
        phone: 'Mobile: +91 98000-10007, ext',
      },
      resume: {
        headline: 'SWE',
        yearsExperience: '4.5 years',
        summary: 'Backend',
        skills: ['TypeScript'],
      },
    });

    expect(parsed.candidate.phone).toBe('919800010007');
    expect(parsed.resume.yearsExperience).toBe(4.5);
  });
});
