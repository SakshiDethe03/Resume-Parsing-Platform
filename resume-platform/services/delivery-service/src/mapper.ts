import {
  EvaloraInterviewContentPayloadSchema,
  type EvaloraInterviewContentPayload,
  type EvaloraSettings,
  type ParsedResumePayload,
} from '@resume-platform/contracts';

export interface BatchDeliveryConfig {
  sector: string;
  roleTitle: string;
  templateId: string;
  delivery: string;
  settings: EvaloraSettings;
}

export class DeliveryMappingError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'DeliveryMappingError';
  }
}

export function mapToEvaloraPayload(input: {
  resumeId: string;
  batchConfig: BatchDeliveryConfig;
  parsedData: ParsedResumePayload;
}): EvaloraInterviewContentPayload {
  const email = input.parsedData.candidate.email?.trim();
  if (!email) {
    throw new DeliveryMappingError(
      'Cannot deliver resume without candidate.email',
      'MISSING_EMAIL',
    );
  }

  const rawPayload = {
    kind: 'resume' as const,
    sector: input.batchConfig.sector,
    roleTitle: input.batchConfig.roleTitle,
    templateId: input.batchConfig.templateId,
    delivery: input.batchConfig.delivery,
    externalRef: input.resumeId,
    settings: input.batchConfig.settings,
    candidate: {
      name: input.parsedData.candidate.name,
      email,
      ...(input.parsedData.candidate.phone ? { phone: input.parsedData.candidate.phone } : {}),
    },
    resume: input.parsedData.resume,
  };

  const parsed = EvaloraInterviewContentPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new DeliveryMappingError(
      `Invalid Evalora interview-content payload: ${details}`,
      'INVALID_EVALORA_PAYLOAD',
    );
  }

  return parsed.data;
}
