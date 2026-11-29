import type { Logger } from '@resume-platform/config';
import { ParsedResumePayloadSchema, type ParsedResumePayload } from '@resume-platform/contracts';
import {
  DEFAULT_MAX_INPUT_CHARS,
  RESUME_RESPONSE_FORMAT,
  buildExtractionMessages,
  buildRepairMessages,
} from './prompts.js';
import {
  LlmExtractionError,
  type ExtractResumeOptions,
  type ExtractResumeResult,
  type LlmProvider,
} from './types.js';

export interface ResumeLlmExtractorOptions {
  provider: LlmProvider;
  primaryModel: string;
  fallbackModels?: string[];
  logger?: Logger;
  maxInputChars?: number;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

export function sanitizeSkillNames(skills: string[]): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];

  for (const rawSkill of skills) {
    for (const part of rawSkill.split(/[,;|•]+/)) {
      let skill = part
        .replace(/^(?:technical\s+)?skills?\s*:\s*/i, '')
        .replace(/^[A-Za-z][A-Za-z0-9 &/]{1,30}:\s*/i, '')
        .replace(
          /^(?:proficient|experienced|expert|skilled|familiar|strong|advanced|intermediate|beginner|knowledge|hands-on)\s+(?:in|with|of|on)\s+/i,
          '',
        )
        .replace(/\s*\([^)]*(?:yr|year|month|exp|beginner|intermediate|advanced|expert|proficient)[^)]*\)/gi, '')
        .replace(/\s*[-–—]\s*\d+(?:\.\d+)?\+?\s*(?:yrs?|years?|months?)\b.*$/i, '')
        .replace(/^[,:;•\-\s]+|[,:;•\-\s]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

      if (!skill || skill.length > 120) continue;
      const key = skill.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push(skill);
    }
  }

  return cleaned;
}

export function sanitizeParsedResume(data: ParsedResumePayload): ParsedResumePayload {
  const rawPhone = data.candidate.phone ?? '';
  const digits = rawPhone.replace(/\D/g, '');
  const cleanPhone = digits.length >= 5 ? digits.slice(0, 20) : null;

  const years =
    data.resume.yearsExperience !== null &&
    data.resume.yearsExperience !== undefined &&
    Number.isFinite(data.resume.yearsExperience)
      ? Math.max(0, Math.min(70, data.resume.yearsExperience))
      : null;

  return {
    ...data,
    candidate: {
      ...data.candidate,
      phone: cleanPhone,
    },
    resume: {
      ...data.resume,
      yearsExperience: years,
      skills: sanitizeSkillNames(data.resume.skills),
    },
  };
}

function parseAndValidate(rawContent: string):
  | { ok: true; data: ParsedResumePayload }
  | { ok: false; error: string } {
  const cleaned = stripJsonCodeFences(rawContent);
  let jsonValue: unknown;
  try {
    jsonValue = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = ParsedResumePayloadSchema.safeParse(jsonValue);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 8)
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    return { ok: false, error: summary };
  }

  return { ok: true, data: sanitizeParsedResume(parsed.data) };
}

/**
 * Runs structured resume extraction with JSON-schema prompting, single-shot repair,
 * and automatic model fallback chain.
 */
export class ResumeLlmExtractor {
  private readonly models: string[];
  private readonly maxInputChars: number;

  constructor(private readonly options: ResumeLlmExtractorOptions) {
    const deduped = [options.primaryModel, ...(options.fallbackModels ?? [])].filter(
      (m, idx, arr) => m.trim().length > 0 && arr.indexOf(m) === idx,
    );
    if (deduped.length === 0) {
      throw new Error('ResumeLlmExtractor requires at least one model');
    }
    this.models = deduped;
    this.maxInputChars = options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
  }

  async extract(input: ExtractResumeOptions): Promise<ExtractResumeResult> {
    const messages = buildExtractionMessages(
      input.resumeText,
      input.maxInputChars ?? this.maxInputChars,
    );

    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let lastError: LlmExtractionError | null = null;

    for (const model of this.models) {
      try {
        const initial = await this.options.provider.complete({
          model,
          messages,
          temperature: 0,
          responseFormat: RESUME_RESPONSE_FORMAT,
        });
        totalTokensIn += initial.tokensIn;
        totalTokensOut += initial.tokensOut;

        const firstCheck = parseAndValidate(initial.content);
        if (firstCheck.ok) {
          return {
            parsedData: firstCheck.data,
            model: initial.model,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            confidence: firstCheck.data.confidence ?? 0.85,
            repaired: false,
          };
        }

        this.options.logger?.warn(
          { model, validationError: firstCheck.error },
          'initial LLM output failed schema validation; attempting one repair call',
        );

        const repaired = await this.options.provider.complete({
          model,
          messages: buildRepairMessages(initial.content, firstCheck.error),
          temperature: 0,
          responseFormat: RESUME_RESPONSE_FORMAT,
        });
        totalTokensIn += repaired.tokensIn;
        totalTokensOut += repaired.tokensOut;

        const repairCheck = parseAndValidate(repaired.content);
        if (repairCheck.ok) {
          return {
            parsedData: repairCheck.data,
            model: repaired.model,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            confidence: repairCheck.data.confidence ?? 0.8,
            repaired: true,
          };
        }

        lastError = new LlmExtractionError(
          `Schema validation failed after repair on model ${model}: ${repairCheck.error}`,
          {
            code: 'SCHEMA_VALIDATION_FAILED',
            retryable: false,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
          },
        );
      } catch (err: unknown) {
        if (err instanceof LlmExtractionError) {
          lastError = new LlmExtractionError(err.message, {
            code: err.code,
            retryable: err.retryable,
            tokensIn: totalTokensIn + err.tokensIn,
            tokensOut: totalTokensOut + err.tokensOut,
          });
        } else {
          lastError = new LlmExtractionError(
            err instanceof Error ? err.message : String(err),
            {
              code: 'LLM_PROVIDER_ERROR',
              retryable: true,
              tokensIn: totalTokensIn,
              tokensOut: totalTokensOut,
            },
          );
        }

        this.options.logger?.warn(
          { model, err: lastError.message, code: lastError.code },
          'model failed in fallback chain; trying next model if available',
        );
      }
    }

    throw (
      lastError ??
      new LlmExtractionError('All models in fallback chain failed', {
        code: 'LLM_CHAIN_EXHAUSTED',
        retryable: true,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
      })
    );
  }
}
