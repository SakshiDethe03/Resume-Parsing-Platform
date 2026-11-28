import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '@resume-platform/config';
import {
  TOPICS,
  buildEventEnvelope,
  type ParsedResumePayload,
  type ResumeParsedEvent,
} from '@resume-platform/contracts';
import type { QueueClient } from '@resume-platform/queue';
import { EvaloraDeliveryError, type EvaloraClient } from './evalora-client.js';
import { DeliveryMappingError, mapToEvaloraPayload } from './mapper.js';
import type { RateLimiter } from './rate-limiter.js';
import type { DeliveryRepository } from './repository.js';

export interface DeliveryProcessorDependencies {
  logger: Logger;
  repository: DeliveryRepository;
  evaloraClient: EvaloraClient;
  rateLimiter: RateLimiter;
  queue: QueueClient;
  rateLimitMaxWaitMs?: number;
  maxInlineAttempts?: number;
  baseBackoffMs?: number;
}

export interface DeliverResumeOptions {
  parsedDataOverride?: ParsedResumePayload;
  correlationId?: string;
  traceId?: string;
}

export type DeliverResumeOutcome =
  | { status: 'DELIVERED'; evaloraStatus: number }
  | { status: 'SKIPPED_ALREADY_DELIVERED' }
  | { status: 'NEEDS_REVIEW'; reason: string }
  | { status: 'FAILED_NON_RETRYABLE'; errorCode: string };

export class DeliveryProcessor {
  private readonly rateLimitMaxWaitMs: number;
  private readonly maxInlineAttempts: number;
  private readonly baseBackoffMs: number;

  constructor(private readonly deps: DeliveryProcessorDependencies) {
    this.rateLimitMaxWaitMs = deps.rateLimitMaxWaitMs ?? 5_000;
    this.maxInlineAttempts = deps.maxInlineAttempts ?? 3;
    this.baseBackoffMs = deps.baseBackoffMs ?? 250;
  }

  async handleResumeParsed(event: ResumeParsedEvent): Promise<void> {
    if (event.payload.needsReview) {
      this.deps.logger.info(
        {
          resumeId: event.payload.resumeId,
          reasons: event.payload.reviewReasons,
          correlationId: event.correlationId,
        },
        'skipping delivery for resume marked NEEDS_REVIEW',
      );
      return;
    }

    await this.deliverResume(event.payload.resumeId, {
      parsedDataOverride: event.payload.parsedData,
      correlationId: event.correlationId,
      traceId: event.traceId,
    });
  }

  async deliverResume(
    resumeId: string,
    options: DeliverResumeOptions = {},
  ): Promise<DeliverResumeOutcome> {
    const correlationId = options.correlationId ?? randomUUID();
    const ctx = await this.deps.repository.getDeliveryContext(resumeId);
    if (!ctx) {
      throw new Error(`Resume context not found for delivery: ${resumeId}`);
    }

    const log = this.deps.logger.child({
      resumeId,
      batchId: ctx.batchId,
      clientId: ctx.clientId,
      correlationId,
    });

    if (ctx.alreadyDelivered || ctx.status === 'DELIVERED') {
      log.debug('resume already delivered; skipping idempotently');
      return { status: 'SKIPPED_ALREADY_DELIVERED' };
    }

    const parsedData = options.parsedDataOverride ?? ctx.parsedData;
    if (!parsedData) {
      await this.deps.repository.recordDeliveryFailure({
        resumeId,
        batchId: ctx.batchId,
        externalRef: resumeId,
        attempts: 1,
        errorCode: 'MISSING_PARSED_DATA',
        targetStatus: 'FAILED_DELIVERY',
      });
      return { status: 'FAILED_NON_RETRYABLE', errorCode: 'MISSING_PARSED_DATA' };
    }

    let payload;
    try {
      payload = mapToEvaloraPayload({
        resumeId,
        batchConfig: ctx.batchConfig,
        parsedData,
      });
    } catch (err: unknown) {
      if (err instanceof DeliveryMappingError) {
        await this.deps.repository.recordDeliveryFailure({
          resumeId,
          batchId: ctx.batchId,
          externalRef: resumeId,
          attempts: 1,
          errorCode: err.code,
          targetStatus: 'NEEDS_REVIEW',
        });
        log.warn({ errorCode: err.code }, 'delivery blocked; resume moved to NEEDS_REVIEW');
        return { status: 'NEEDS_REVIEW', reason: err.code };
      }
      throw err;
    }

    let lastError: EvaloraDeliveryError | null = null;

    for (let attempt = 1; attempt <= this.maxInlineAttempts; attempt += 1) {
      await this.deps.rateLimiter.acquireOrWait('evalora:global', this.rateLimitMaxWaitMs);

      try {
        const response = await this.deps.evaloraClient.deliver(payload, ctx.evaloraApiKeyRef);
        const deliveredAt = new Date().toISOString();

        const saved = await this.deps.repository.recordDeliverySuccess({
          resumeId,
          batchId: ctx.batchId,
          externalRef: payload.externalRef,
          requestPayload: payload,
          responseStatus: response.statusCode,
          responseBody: response.body,
          attempts: attempt,
          deliveredAt,
        });

        if (saved) {
          const deliveredEvent = buildEventEnvelope(
            TOPICS.RESUME_DELIVERED,
            {
              resumeId,
              batchId: ctx.batchId,
              clientId: ctx.clientId,
              externalRef: payload.externalRef,
              evaloraStatus: response.statusCode,
              deliveredAt,
            },
            { correlationId, traceId: options.traceId },
          );
          await this.deps.repository.appendAuditEvents([deliveredEvent]);
          await this.deps.queue.publish(TOPICS.RESUME_DELIVERED, deliveredEvent);
        }

        log.info(
          { evaloraStatus: response.statusCode, attempts: attempt },
          'resume delivered to Evalora',
        );
        return { status: 'DELIVERED', evaloraStatus: response.statusCode };
      } catch (err: unknown) {
        const deliveryErr =
          err instanceof EvaloraDeliveryError
            ? err
            : new EvaloraDeliveryError(
                err instanceof Error ? err.message : String(err),
                { code: 'DELIVERY_UNKNOWN_ERROR', retryable: true },
              );
        lastError = deliveryErr;

        if (!deliveryErr.retryable) {
          await this.deps.repository.recordDeliveryFailure({
            resumeId,
            batchId: ctx.batchId,
            externalRef: payload.externalRef,
            requestPayload: payload,
            responseStatus: deliveryErr.statusCode,
            responseBody: deliveryErr.message,
            attempts: attempt,
            errorCode: deliveryErr.code,
            targetStatus: 'FAILED_DELIVERY',
          });

          const failedEvent = buildEventEnvelope(
            TOPICS.RESUME_FAILED,
            {
              resumeId,
              batchId: ctx.batchId,
              clientId: ctx.clientId,
              stage: 'DELIVERY' as const,
              errorCode: deliveryErr.code,
              errorMessage: deliveryErr.message.slice(0, 500),
              retryable: false,
            },
            { correlationId, traceId: options.traceId },
          );
          await this.deps.repository.appendAuditEvents([failedEvent]);
          await this.deps.queue.publish(TOPICS.RESUME_FAILED, failedEvent);
          log.warn({ errorCode: deliveryErr.code }, 'non-retryable Evalora delivery failure');
          return { status: 'FAILED_NON_RETRYABLE', errorCode: deliveryErr.code };
        }

        if (attempt < this.maxInlineAttempts) {
          const jitter = Math.floor(Math.random() * 100);
          const backoffMs =
            deliveryErr.retryAfterMs ?? this.baseBackoffMs * 2 ** (attempt - 1) + jitter;
          log.warn(
            { attempt, backoffMs, errorCode: deliveryErr.code },
            'transient Evalora delivery error; backing off before retry',
          );
          await delay(backoffMs);
        }
      }
    }

    await this.deps.repository.recordDeliveryFailure({
      resumeId,
      batchId: ctx.batchId,
      externalRef: payload.externalRef,
      requestPayload: payload,
      responseStatus: lastError?.statusCode,
      responseBody: lastError?.message,
      attempts: this.maxInlineAttempts,
      errorCode: lastError?.code ?? 'DELIVERY_RETRY_EXHAUSTED',
      targetStatus: 'FAILED_DELIVERY',
    });

    throw (
      lastError ??
      new EvaloraDeliveryError('Delivery attempts exhausted', {
        code: 'DELIVERY_RETRY_EXHAUSTED',
        retryable: true,
      })
    );
  }
}
