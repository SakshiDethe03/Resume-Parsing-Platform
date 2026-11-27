import { z } from 'zod';
import { ParsedResumeContentSchema } from './resume.js';

export const EvaloraSettingsSchema = z.object({
  language: z.string().trim().min(2).max(20).default('en'),
  durationMinutes: z.number().int().min(5).max(180).default(30),
});
export type EvaloraSettings = z.infer<typeof EvaloraSettingsSchema>;

export const EvaloraCandidateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email(),
  phone: z.string().trim().min(5).max(40).optional(),
});
export type EvaloraCandidate = z.infer<typeof EvaloraCandidateSchema>;

export const EvaloraInterviewContentPayloadSchema = z.object({
  kind: z.literal('resume'),
  sector: z.string().trim().min(1).max(120),
  roleTitle: z.string().trim().min(1).max(200),
  templateId: z.string().trim().min(1).max(120),
  delivery: z.string().trim().min(1).max(80),
  externalRef: z.string().trim().min(1).max(200),
  settings: EvaloraSettingsSchema,
  candidate: EvaloraCandidateSchema,
  resume: ParsedResumeContentSchema,
});
export type EvaloraInterviewContentPayload = z.infer<typeof EvaloraInterviewContentPayloadSchema>;
