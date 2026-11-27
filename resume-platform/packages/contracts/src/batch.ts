import { z } from 'zod';
import { EvaloraSettingsSchema } from './evalora.js';
import { BatchStatusSchema, ResumeStatusSchema } from './status.js';

export const SUPPORTED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/png',
  'image/jpeg',
] as const;

export const SupportedMimeTypeSchema = z.enum(SUPPORTED_MIME_TYPES);
export type SupportedMimeType = z.infer<typeof SupportedMimeTypeSchema>;

export const MAX_UPLOAD_URLS_PER_REQUEST = 500;
export const DEFAULT_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

export const CreateBatchRequestSchema = z.object({
  sector: z.string().trim().min(1).max(120),
  roleTitle: z.string().trim().min(1).max(200),
  templateId: z.string().trim().min(1).max(120),
  delivery: z.string().trim().min(1).max(80).default('email'),
  settings: EvaloraSettingsSchema.default({ language: 'en', durationMinutes: 30 }),
});
export type CreateBatchRequest = z.infer<typeof CreateBatchRequestSchema>;

export const BatchCountsSchema = z.record(ResumeStatusSchema, z.number().int().nonnegative());
export type BatchCounts = z.infer<typeof BatchCountsSchema>;

export const BatchResponseSchema = z.object({
  id: z.string().uuid(),
  clientId: z.string().uuid(),
  sector: z.string(),
  roleTitle: z.string(),
  templateId: z.string(),
  delivery: z.string(),
  settings: EvaloraSettingsSchema,
  status: BatchStatusSchema,
  totalFiles: z.number().int().nonnegative(),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  createdAt: z.string().datetime(),
});
export type BatchResponse = z.infer<typeof BatchResponseSchema>;

export const UploadFileDescriptorSchema = z.object({
  clientFileId: z.string().trim().min(1).max(128),
  fileName: z.string().trim().min(1).max(255),
  mimeType: SupportedMimeTypeSchema,
  sizeBytes: z.number().int().positive().max(DEFAULT_MAX_FILE_SIZE_BYTES),
  contentHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'contentHash must be a lowercase/hex SHA-256 digest')
    .optional(),
});
export type UploadFileDescriptor = z.infer<typeof UploadFileDescriptorSchema>;

export const RequestUploadUrlsRequestSchema = z.object({
  files: z.array(UploadFileDescriptorSchema).min(1).max(MAX_UPLOAD_URLS_PER_REQUEST),
});
export type RequestUploadUrlsRequest = z.infer<typeof RequestUploadUrlsRequestSchema>;

export const SignedUploadUrlItemSchema = z.object({
  clientFileId: z.string(),
  resumeId: z.string().uuid(),
  fileKey: z.string(),
  uploadUrl: z.string().url(),
  expiresAt: z.string().datetime(),
  deduped: z.boolean().default(false),
});
export type SignedUploadUrlItem = z.infer<typeof SignedUploadUrlItemSchema>;

export const RequestUploadUrlsResponseSchema = z.object({
  batchId: z.string().uuid(),
  items: z.array(SignedUploadUrlItemSchema),
});
export type RequestUploadUrlsResponse = z.infer<typeof RequestUploadUrlsResponseSchema>;
