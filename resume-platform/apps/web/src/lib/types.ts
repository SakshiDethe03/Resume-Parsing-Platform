export type ResumeStatus =
  | 'PENDING_UPLOAD'
  | 'UPLOADED'
  | 'TEXT_EXTRACTED'
  | 'PARSED'
  | 'DELIVERED'
  | 'NEEDS_REVIEW'
  | 'FAILED_UPLOAD'
  | 'FAILED_PARSE'
  | 'FAILED_EXTRACT'
  | 'FAILED_DELIVERY';

export type BatchStatus =
  | 'CREATED'
  | 'UPLOADING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'COMPLETED_WITH_ERRORS'
  | 'FAILED';

export interface BatchSummary {
  id: string;
  clientId: string;
  sector: string;
  roleTitle: string;
  templateId: string;
  delivery: string;
  settings: {
    language: string;
    durationMinutes: number;
  };
  status: BatchStatus;
  totalFiles: number;
  counts: Record<string, number>;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
  updatedAt: string;
}

export interface ResumeListItem {
  id: string;
  batchId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: ResumeStatus;
  errorCode: string | null;
  attempts: number;
  candidateName: string | null;
  candidateEmail: string | null;
  confidence: number | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ParsedResumePayload {
  candidate: {
    name: string;
    email?: string | null;
    phone?: string | null;
  };
  resume: {
    headline: string;
    yearsExperience?: number | null;
    summary: string;
    skills: string[];
    experience: Array<{
      company: string;
      role: string;
      start?: string | null;
      end?: string | null;
      highlights: string[];
    }>;
    education: Array<{
      institution: string;
      degree?: string | null;
      field?: string | null;
      endYear?: number | string | null;
    }>;
    projects: Array<{ name: string; description: string }>;
    certifications: string[];
  };
  confidence?: number;
}

export interface ResumeDetailRecord extends ResumeListItem {
  fileKey: string;
  contentHash: string | null;
  rawTextRef: string | null;
  parsedData: ParsedResumePayload | null;
  delivery: {
    externalRef: string;
    responseStatus: number | null;
    responseBody: string | null;
    attempts: number;
    deliveredAt: string | null;
  } | null;
  events: Array<{
    eventId: string;
    eventType: string;
    occurredAt: string;
    payload: unknown;
  }>;
}

export interface ClientSettingsView {
  clientId: string;
  name: string;
  hasEvaloraApiKey: boolean;
  evaloraApiKeyMasked: string | null;
  defaults: {
    sector: string;
    roleTitle: string;
    templateId: string;
    delivery: string;
    language: string;
    durationMinutes: number;
  };
}

export interface SignedUploadUrlItem {
  clientFileId: string;
  resumeId: string;
  fileKey: string;
  uploadUrl: string;
  expiresAt: string;
  deduped: boolean;
}
