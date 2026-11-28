import type { Logger } from '@resume-platform/config';
import {
  TOPICS,
  buildEventEnvelope,
  type ResumeTextExtractedEvent,
} from '@resume-platform/contracts';
import { LlmExtractionError, type ResumeLlmExtractor } from '@resume-platform/llm';
import type { QueueClient } from '@resume-platform/queue';
import type { RateLimiter } from './rate-limiter.js';
import type { AiExtractRepository } from './repository.js';
import type { TextBlobReader } from './text-store.js';

export interface AiExtractProcessorDependencies {
  logger: Logger;
  repository: AiExtractRepository;
  textReader: TextBlobReader;
  extractor: ResumeLlmExtractor;
  rateLimiter: RateLimiter;
  queue: QueueClient;
  minConfidence?: number;
  rateLimitMaxWaitMs?: number;
  schemaVersion?: string;
}

const ALREADY_EXTRACTED_STATUSES = new Set(['PARSED', 'DELIVERED', 'NEEDS_REVIEW']);

export class AiExtractProcessor {
  private readonly minConfidence: number;
  private readonly rateLimitMaxWaitMs: number;
  private readonly schemaVersion: string;

  constructor(private readonly deps: AiExtractProcessorDependencies) {
    this.minConfidence = deps.minConfidence ?? 0.5;
    this.rateLimitMaxWaitMs = deps.rateLimitMaxWaitMs ?? 5_000;
    this.schemaVersion = deps.schemaVersion ?? '1.0.0';
  }

  async handleTextExtracted(event: ResumeTextExtractedEvent): Promise<void> {
    const { resumeId, batchId, clientId, rawTextRef } = event.payload;
    const log = this.deps.logger.child({
      resumeId,
      batchId,
      clientId,
      correlationId: event.correlationId,
    });

    const state = await this.deps.repository.getResumeState(resumeId);
    if (state && ALREADY_EXTRACTED_STATUSES.has(state.status)) {
      log.debug({ status: state.status }, 'skipping already AI-extracted resume');
      return;
    }

    await this.deps.rateLimiter.acquireOrWait('openrouter:global', this.rateLimitMaxWaitMs);

    const resumeText = await this.deps.textReader.readText(rawTextRef);

    try {
      const result = await this.deps.extractor.extract({ resumeText });

      const reviewReasons: string[] = [];
      if (!result.parsedData.candidate.email) {
        reviewReasons.push('MISSING_EMAIL');
      }
      if (result.confidence < this.minConfidence) {
        reviewReasons.push('LOW_CONFIDENCE');
      }

      const needsReview = reviewReasons.length > 0;
      const targetStatus = needsReview ? ('NEEDS_REVIEW' as const) : ('PARSED' as const);

      const saved = await this.deps.repository.saveParsedResult({
        resumeId,
        batchId,
        rawTextRef,
        parsedData: result.parsedData,
        model: result.model,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        confidence: result.confidence,
        schemaVersion: this.schemaVersion,
        status: targetStatus,
        errorCode: needsReview ? reviewReasons[0] ?? null : null,
      });

      if (!saved) {
        log.debug('resume state already advanced before saveParsedResult');
        return;
      }

      const parsedEvent = buildEventEnvelope(
        TOPICS.RESUME_PARSED,
        {
          resumeId,
          batchId,
          clientId,
          parsedData: result.parsedData,
          model: result.model,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          confidence: result.confidence,
          schemaVersion: this.schemaVersion,
          needsReview,
          reviewReasons,
        },
        { correlationId: event.correlationId, traceId: event.traceId },
      );

      await this.deps.repository.appendAuditEvents([parsedEvent]);
      await this.deps.queue.publish(TOPICS.RESUME_PARSED, parsedEvent);

      log.info(
        {
          model: result.model,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          confidence: result.confidence,
          needsReview,
          repaired: result.repaired,
        },
        'resume AI extraction complete',
      );
    } catch (err: unknown) {
      if (err instanceof LlmExtractionError && !err.retryable) {
        await this.deps.repository.markExtractFailed({
          resumeId,
          batchId,
          errorCode: err.code,
        });
        const failedEvent = buildEventEnvelope(
          TOPICS.RESUME_FAILED,
          {
            resumeId,
            batchId,
            clientId,
            stage: 'AI_EXTRACT' as const,
            errorCode: err.code,
            errorMessage: err.message.slice(0, 500),
            retryable: false,
          },
          { correlationId: event.correlationId, traceId: event.traceId },
        );
        await this.deps.repository.appendAuditEvents([failedEvent]);
        await this.deps.queue.publish(TOPICS.RESUME_FAILED, failedEvent);
        log.warn({ errorCode: err.code }, 'non-retryable AI extraction failure recorded');
        return;
      }

      throw err;
    }
  }
}
