import { z } from 'zod';

export const RESUME_STATUSES = [
  'PENDING_UPLOAD',
  'UPLOADED',
  'TEXT_EXTRACTED',
  'PARSED',
  'DELIVERED',
  'NEEDS_REVIEW',
  'FAILED_UPLOAD',
  'FAILED_PARSE',
  'FAILED_EXTRACT',
  'FAILED_DELIVERY',
] as const;

export const ResumeStatusSchema = z.enum(RESUME_STATUSES);
export type ResumeStatus = z.infer<typeof ResumeStatusSchema>;

export const BATCH_STATUSES = [
  'CREATED',
  'UPLOADING',
  'PROCESSING',
  'COMPLETED',
  'COMPLETED_WITH_ERRORS',
  'FAILED',
] as const;

export const BatchStatusSchema = z.enum(BATCH_STATUSES);
export type BatchStatus = z.infer<typeof BatchStatusSchema>;

const ALLOWED_TRANSITIONS: Record<ResumeStatus, ReadonlySet<ResumeStatus>> = {
  PENDING_UPLOAD: new Set(['UPLOADED', 'FAILED_UPLOAD']),
  UPLOADED: new Set(['TEXT_EXTRACTED', 'FAILED_PARSE']),
  TEXT_EXTRACTED: new Set(['PARSED', 'NEEDS_REVIEW', 'FAILED_EXTRACT']),
  PARSED: new Set(['DELIVERED', 'NEEDS_REVIEW', 'FAILED_DELIVERY']),
  NEEDS_REVIEW: new Set(['PARSED', 'DELIVERED', 'FAILED_DELIVERY']),
  DELIVERED: new Set(),
  FAILED_UPLOAD: new Set(['UPLOADED']),
  FAILED_PARSE: new Set(['UPLOADED', 'TEXT_EXTRACTED']),
  FAILED_EXTRACT: new Set(['TEXT_EXTRACTED', 'PARSED']),
  FAILED_DELIVERY: new Set(['PARSED', 'DELIVERED']),
};

/**
 * Checks whether transitioning a resume from `from` to `to` is valid under the
 * monotonic pipeline state machine (including explicit DLQ/manual retries).
 */
export function canTransitionResumeStatus(from: ResumeStatus, to: ResumeStatus): boolean {
  if (from === to) {
    return true;
  }
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function isTerminalResumeStatus(status: ResumeStatus): boolean {
  return status === 'DELIVERED';
}
