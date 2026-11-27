import { z } from 'zod';

export const CandidateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().nullable().optional(),
  phone: z.string().trim().min(5).max(40).nullable().optional(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const ExperienceItemSchema = z.object({
  company: z.string().trim().min(1).max(200),
  role: z.string().trim().min(1).max(200),
  start: z.string().trim().max(50).nullable().optional(),
  end: z.string().trim().max(50).nullable().optional(),
  highlights: z.array(z.string().trim().min(1).max(1000)).default([]),
});
export type ExperienceItem = z.infer<typeof ExperienceItemSchema>;

export const EducationItemSchema = z.object({
  institution: z.string().trim().min(1).max(200),
  degree: z.string().trim().max(200).nullable().optional(),
  field: z.string().trim().max(200).nullable().optional(),
  endYear: z.union([z.number().int().min(1950).max(2100), z.string().trim().max(20)]).nullable().optional(),
});
export type EducationItem = z.infer<typeof EducationItemSchema>;

export const ProjectItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
});
export type ProjectItem = z.infer<typeof ProjectItemSchema>;

export const ParsedResumeContentSchema = z.object({
  headline: z.string().trim().max(300).default(''),
  yearsExperience: z.number().min(0).max(70).nullable().optional(),
  summary: z.string().trim().max(4000).default(''),
  skills: z.array(z.string().trim().min(1).max(120)).default([]),
  experience: z.array(ExperienceItemSchema).default([]),
  education: z.array(EducationItemSchema).default([]),
  projects: z.array(ProjectItemSchema).default([]),
  certifications: z.array(z.string().trim().min(1).max(250)).default([]),
});
export type ParsedResumeContent = z.infer<typeof ParsedResumeContentSchema>;

export const ParsedResumePayloadSchema = z.object({
  candidate: CandidateSchema,
  resume: ParsedResumeContentSchema,
  confidence: z.number().min(0).max(1).optional(),
});
export type ParsedResumePayload = z.infer<typeof ParsedResumePayloadSchema>;
