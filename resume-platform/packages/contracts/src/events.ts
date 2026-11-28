import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SupportedMimeTypeSchema } from './batch.js';
import { ParsedResumePayloadSchema } from './resume.js';
import { ResumeStatusSchema } from './status.js';

export const TOPICS = {
  RESUME_UPLOADED: 'resume.uploaded',
  RESUME_TEXT_EXTRACTED: 'resume.text_extracted',
  RESUME_PARSED: 'resume.parsed',
  RESUME_DELIVERED: 'resume.delivered',
  RESUME_FAILED: 'resume.failed',
  RESUME_STATUS_CHANGED: 'resume.status_changed',
} as const;

export type TopicName = (typeof TOPICS)[keyof typeof TOPICS];

export function dlqTopic(topic: TopicName): string {
  return `${topic}.dlq`;
}

export const EventMetadataSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.string().min(1),
  occurredAt: z.string().datetime(),
  correlationId: z.string().min(1),
  traceId: z.string().optional(),
  attempt: z.number().int().positive().default(1),
});
export type EventMetadata = z.infer<typeof EventMetadataSchema>;

export function createEventEnvelopeSchema<
  TEventType extends TopicName,
  T extends z.ZodTypeAny,
>(eventType: TEventType, payloadSchema: T) {
  return EventMetadataSchema.extend({
    eventType: z.literal(eventType),
    payload: payloadSchema,
  });
}

export const ResumeUploadedPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  fileKey: z.string().min(1),
  fileName: z.string().min(1),
  mimeType: SupportedMimeTypeSchema,
  sizeBytes: z.number().int().positive(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
});
export type ResumeUploadedPayload = z.infer<typeof ResumeUploadedPayloadSchema>;
export const ResumeUploadedEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_UPLOADED,
  ResumeUploadedPayloadSchema,
);
export type ResumeUploadedEvent = z.infer<typeof ResumeUploadedEventSchema>;

export const ExtractionMethodSchema = z.enum(['pdf', 'docx', 'ocr', 'dedupe']);
export type ExtractionMethod = z.infer<typeof ExtractionMethodSchema>;

export const ResumeTextExtractedPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  rawTextRef: z.string().min(1),
  charCount: z.number().int().nonnegative(),
  extractionMethod: ExtractionMethodSchema,
  deduped: z.boolean().default(false),
});
export type ResumeTextExtractedPayload = z.infer<typeof ResumeTextExtractedPayloadSchema>;
export const ResumeTextExtractedEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_TEXT_EXTRACTED,
  ResumeTextExtractedPayloadSchema,
);
export type ResumeTextExtractedEvent = z.infer<typeof ResumeTextExtractedEventSchema>;

export const ResumeParsedPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  parsedData: ParsedResumePayloadSchema,
  model: z.string().min(1),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1),
  schemaVersion: z.string().default('1.0.0'),
  needsReview: z.boolean(),
  reviewReasons: z.array(z.string()).default([]),
});
export type ResumeParsedPayload = z.infer<typeof ResumeParsedPayloadSchema>;
export const ResumeParsedEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_PARSED,
  ResumeParsedPayloadSchema,
);
export type ResumeParsedEvent = z.infer<typeof ResumeParsedEventSchema>;

export const ResumeDeliveredPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  externalRef: z.string().min(1),
  evaloraStatus: z.number().int().min(100).max(599),
  deliveredAt: z.string().datetime(),
});
export type ResumeDeliveredPayload = z.infer<typeof ResumeDeliveredPayloadSchema>;
export const ResumeDeliveredEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_DELIVERED,
  ResumeDeliveredPayloadSchema,
);
export type ResumeDeliveredEvent = z.infer<typeof ResumeDeliveredEventSchema>;

export const FailureStageSchema = z.enum(['UPLOAD', 'PARSE', 'AI_EXTRACT', 'DELIVERY']);
export type FailureStage = z.infer<typeof FailureStageSchema>;

export const ResumeFailedPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  stage: FailureStageSchema,
  errorCode: z.string().min(1),
  errorMessage: z.string().min(1),
  retryable: z.boolean(),
});
export type ResumeFailedPayload = z.infer<typeof ResumeFailedPayloadSchema>;
export const ResumeFailedEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_FAILED,
  ResumeFailedPayloadSchema,
);
export type ResumeFailedEvent = z.infer<typeof ResumeFailedEventSchema>;

export const ResumeStatusChangedPayloadSchema = z.object({
  resumeId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientId: z.string().uuid(),
  previousStatus: ResumeStatusSchema.nullable(),
  newStatus: ResumeStatusSchema,
  errorCode: z.string().nullable().optional(),
});
export type ResumeStatusChangedPayload = z.infer<typeof ResumeStatusChangedPayloadSchema>;
export const ResumeStatusChangedEventSchema = createEventEnvelopeSchema(
  TOPICS.RESUME_STATUS_CHANGED,
  ResumeStatusChangedPayloadSchema,
);
export type ResumeStatusChangedEvent = z.infer<typeof ResumeStatusChangedEventSchema>;

export const PlatformEventSchema = z.discriminatedUnion('eventType', [
  ResumeUploadedEventSchema,
  ResumeTextExtractedEventSchema,
  ResumeParsedEventSchema,
  ResumeDeliveredEventSchema,
  ResumeFailedEventSchema,
  ResumeStatusChangedEventSchema,
]);
export type PlatformEvent = z.infer<typeof PlatformEventSchema>;

export function buildEventEnvelope<TEventType extends TopicName, TPayload>(
  eventType: TEventType,
  payload: TPayload,
  options: { correlationId?: string; traceId?: string; attempt?: number } = {},
) {
  return {
    eventId: randomUUID(),
    eventType,
    occurredAt: new Date().toISOString(),
    correlationId: options.correlationId ?? randomUUID(),
    ...(options.traceId ? { traceId: options.traceId } : {}),
    attempt: options.attempt ?? 1,
    payload,
  };
}
