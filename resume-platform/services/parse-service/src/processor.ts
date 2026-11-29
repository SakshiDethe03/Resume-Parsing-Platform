import type { Logger } from '@resume-platform/config';
import {
  TOPICS,
  buildEventEnvelope,
  type ExtractionMethod,
  type ResumeUploadedEvent,
} from '@resume-platform/contracts';
import type { QueueClient } from '@resume-platform/queue';
import { normalizeExtractedText, type TextExtractor } from './extractor.js';
import type { OcrProvider } from './ocr.js';
import type { ParseRepository, ReusableContentResult } from './repository.js';
import type { ObjectStorageClient } from './storage.js';

export interface ParseProcessorDependencies {
  logger: Logger;
  repository: ParseRepository;
  storage: ObjectStorageClient;
  extractor: TextExtractor;
  ocrProvider: OcrProvider;
  queue: QueueClient;
  minExtractedChars?: number;
}

const ALREADY_ADVANCED_STATUSES = new Set([
  'TEXT_EXTRACTED',
  'PARSED',
  'DELIVERED',
  'NEEDS_REVIEW',
]);

export class ParseProcessor {
  private readonly minExtractedChars: number;

  constructor(private readonly deps: ParseProcessorDependencies) {
    this.minExtractedChars = deps.minExtractedChars ?? 50;
  }

  async handleResumeUploaded(event: ResumeUploadedEvent): Promise<void> {
    const { resumeId, batchId, clientId, fileKey, fileName, mimeType } = event.payload;
    const log = this.deps.logger.child({
      resumeId,
      batchId,
      clientId,
      correlationId: event.correlationId,
    });

    const state = await this.deps.repository.getResumeState(resumeId);
    if (state && ALREADY_ADVANCED_STATUSES.has(state.status)) {
      log.debug({ status: state.status }, 'skipping already-processed resume');
      return;
    }

    // Fast pre-download dedupe when client supplied a SHA-256 hash.
    if (event.payload.contentHash) {
      const preMatch = await this.deps.repository.findReusableByContentHash(
        clientId,
        event.payload.contentHash.toLowerCase(),
        resumeId,
      );
      if (preMatch) {
        await this.emitDedupedResult(
          event,
          event.payload.contentHash.toLowerCase(),
          preMatch,
        );
        log.info({ kind: preMatch.kind }, 'reused existing content via pre-download hash');
        return;
      }
    }

    const buffer = await this.deps.storage.downloadBuffer(fileKey);
    const extracted = await this.deps.extractor.extract(buffer, mimeType);
    const contentHash = extracted.contentHash;

    // Post-download authoritative SHA-256 dedupe check.
    const match = await this.deps.repository.findReusableByContentHash(
      clientId,
      contentHash,
      resumeId,
    );
    if (match) {
      await this.emitDedupedResult(event, contentHash, match);
      log.info({ kind: match.kind, contentHash }, 'reused existing content via SHA-256 dedupe');
      return;
    }

    let finalText = extracted.text;
    let method: ExtractionMethod =
      extracted.method === 'image' ? 'ocr' : extracted.method;

    if (finalText.length < this.minExtractedChars) {
      log.info(
        { nativeChars: finalText.length, mimeType },
        'native extraction below threshold; invoking OCR fallback',
      );
      const ocrResult = await this.deps.ocrProvider.extractText({
        buffer,
        mimeType,
        fileName,
        fileKey,
      });
      const normalizedOcr = normalizeExtractedText(ocrResult.text);
      if (normalizedOcr.length > finalText.length) {
        finalText = normalizedOcr;
        method = 'ocr';
      }
    }

    if (finalText.length < this.minExtractedChars) {
      await this.deps.repository.markParseFailed({
        resumeId,
        batchId,
        contentHash,
        errorCode: 'EMPTY_TEXT',
      });
      const failedEvent = buildEventEnvelope(
        TOPICS.RESUME_FAILED,
        {
          resumeId,
          batchId,
          clientId,
          stage: 'PARSE' as const,
          errorCode: 'EMPTY_TEXT',
          errorMessage: `Extracted text too short (${finalText.length} chars) after ${method} extraction`,
          retryable: false,
        },
        { correlationId: event.correlationId, traceId: event.traceId },
      );
      await this.deps.repository.appendAuditEvents([failedEvent]);
      await this.deps.queue.publish(TOPICS.RESUME_FAILED, failedEvent);
      log.warn({ charCount: finalText.length }, 'resume marked FAILED_PARSE due to empty text');
      return;
    }

    const textBlobKey = `clients/${clientId}/extracted-text/${contentHash}.txt`;
    const rawTextRef = await this.deps.storage.uploadText(textBlobKey, finalText);

    const transitioned = await this.deps.repository.markTextExtracted({
      resumeId,
      batchId,
      contentHash,
    });
    if (!transitioned) {
      log.debug('resume state already advanced before markTextExtracted');
      return;
    }

    const outEvent = buildEventEnvelope(
      TOPICS.RESUME_TEXT_EXTRACTED,
      {
        resumeId,
        batchId,
        clientId,
        contentHash,
        rawTextRef,
        charCount: finalText.length,
        extractionMethod: method,
        deduped: false,
      },
      { correlationId: event.correlationId, traceId: event.traceId },
    );

    await this.deps.repository.appendAuditEvents([outEvent]);
    await this.deps.queue.publish(TOPICS.RESUME_TEXT_EXTRACTED, outEvent);
    log.info({ method, charCount: finalText.length }, 'resume text extracted');
  }

  private async emitDedupedResult(
    event: ResumeUploadedEvent,
    contentHash: string,
    match: NonNullable<ReusableContentResult>,
  ): Promise<void> {
    const { resumeId, batchId, clientId } = event.payload;

    if (match.kind === 'parsed') {
      const hasEmail = Boolean(match.parsedData.candidate.email);
      const status = hasEmail ? 'PARSED' : 'NEEDS_REVIEW';
      const saved = await this.deps.repository.saveDedupedParsedResume({
        resumeId,
        batchId,
        clientId,
        contentHash,
        rawTextRef: match.rawTextRef,
        parsedData: match.parsedData,
        model: match.model,
        confidence: match.confidence,
        schemaVersion: match.schemaVersion,
        status,
      });
      if (!saved) return;

      const parsedEvent = buildEventEnvelope(
        TOPICS.RESUME_PARSED,
        {
          resumeId,
          batchId,
          clientId,
          parsedData: match.parsedData,
          model: `${match.model}#dedupe`,
          tokensIn: 0,
          tokensOut: 0,
          confidence: match.confidence,
          schemaVersion: match.schemaVersion,
          needsReview: !hasEmail,
          reviewReasons: hasEmail ? [] : ['MISSING_EMAIL'],
        },
        { correlationId: event.correlationId, traceId: event.traceId },
      );

      await this.deps.repository.appendAuditEvents([parsedEvent]);
      await this.deps.queue.publish(TOPICS.RESUME_PARSED, parsedEvent);
      return;
    }

    const transitioned = await this.deps.repository.markTextExtracted({
      resumeId,
      batchId,
      contentHash,
    });
    if (!transitioned) return;

    const textEvent = buildEventEnvelope(
      TOPICS.RESUME_TEXT_EXTRACTED,
      {
        resumeId,
        batchId,
        clientId,
        contentHash,
        rawTextRef: match.rawTextRef,
        charCount: match.charCount,
        extractionMethod: 'dedupe' as const,
        deduped: true,
      },
      { correlationId: event.correlationId, traceId: event.traceId },
    );

    await this.deps.repository.appendAuditEvents([textEvent]);
    await this.deps.queue.publish(TOPICS.RESUME_TEXT_EXTRACTED, textEvent);
  }
}
