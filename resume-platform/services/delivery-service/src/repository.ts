import { randomUUID } from 'node:crypto';
import type {
  EvaloraInterviewContentPayload,
  ParsedResumePayload,
  PlatformEvent,
  ResumeStatus,
} from '@resume-platform/contracts';
import type { Pool, PoolClient } from 'pg';
import type { BatchDeliveryConfig } from './mapper.js';

export interface DeliveryContextRecord {
  resumeId: string;
  batchId: string;
  clientId: string;
  status: ResumeStatus;
  evaloraApiKeyRef: string | null;
  batchConfig: BatchDeliveryConfig;
  parsedData: ParsedResumePayload | null;
  alreadyDelivered: boolean;
}

export interface RecordDeliverySuccessInput {
  resumeId: string;
  batchId: string;
  externalRef: string;
  requestPayload: EvaloraInterviewContentPayload;
  responseStatus: number;
  responseBody: string;
  attempts: number;
  deliveredAt: string;
}

export interface RecordDeliveryFailureInput {
  resumeId: string;
  batchId: string;
  externalRef: string;
  requestPayload?: EvaloraInterviewContentPayload;
  responseStatus?: number;
  responseBody?: string;
  attempts: number;
  errorCode: string;
  targetStatus: 'FAILED_DELIVERY' | 'NEEDS_REVIEW';
}

export interface DeliveryRepository {
  getDeliveryContext: (resumeId: string) => Promise<DeliveryContextRecord | null>;
  recordDeliverySuccess: (input: RecordDeliverySuccessInput) => Promise<boolean>;
  recordDeliveryFailure: (input: RecordDeliveryFailureInput) => Promise<void>;
  appendAuditEvents: (events: PlatformEvent[]) => Promise<void>;
  ping: () => Promise<boolean>;
}

export class PostgresDeliveryRepository implements DeliveryRepository {
  constructor(private readonly pool: Pool) {}

  async getDeliveryContext(resumeId: string): Promise<DeliveryContextRecord | null> {
    const res = await this.pool.query<{
      resume_id: string;
      batch_id: string;
      client_id: string;
      status: ResumeStatus;
      evalora_api_key_ref: string | null;
      sector: string;
      role_title: string;
      template_id: string;
      delivery: string;
      settings: BatchDeliveryConfig['settings'];
      parsed_json: ParsedResumePayload | null;
      delivered_at: Date | string | null;
    }>(
      `SELECT
         r.id AS resume_id,
         r.batch_id,
         r.client_id,
         r.status,
         c.evalora_api_key_ref,
         b.sector,
         b.role_title,
         b.template_id,
         b.delivery,
         b.settings,
         pr.parsed_json,
         d.delivered_at
       FROM resumes r
       INNER JOIN batches b ON b.id = r.batch_id
       INNER JOIN clients c ON c.id = r.client_id
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       LEFT JOIN deliveries d ON d.external_ref = r.id::text
       WHERE r.id = $1
       LIMIT 1`,
      [resumeId],
    );

    const row = res.rows[0];
    if (!row) return null;

    return {
      resumeId: row.resume_id,
      batchId: row.batch_id,
      clientId: row.client_id,
      status: row.status,
      evaloraApiKeyRef: row.evalora_api_key_ref,
      batchConfig: {
        sector: row.sector,
        roleTitle: row.role_title,
        templateId: row.template_id,
        delivery: row.delivery,
        settings: row.settings,
      },
      parsedData: row.parsed_json,
      alreadyDelivered: row.status === 'DELIVERED' || row.delivered_at !== null,
    };
  }

  async recordDeliverySuccess(input: RecordDeliverySuccessInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const updated = await client.query(
        `UPDATE resumes
         SET status = 'DELIVERED',
             error_code = NULL,
             attempts = attempts + $2,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('PARSED', 'NEEDS_REVIEW', 'FAILED_DELIVERY')
         RETURNING id`,
        [input.resumeId, input.attempts],
      );

      if (!updated.rowCount || updated.rowCount === 0) {
        await client.query('COMMIT');
        return false;
      }

      await client.query(
        `INSERT INTO deliveries (
           id, resume_id, external_ref, request_payload, response_status, response_body, attempts, delivered_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::timestamptz)
         ON CONFLICT (external_ref) DO UPDATE
         SET request_payload = EXCLUDED.request_payload,
             response_status = EXCLUDED.response_status,
             response_body = EXCLUDED.response_body,
             attempts = deliveries.attempts + EXCLUDED.attempts,
             delivered_at = EXCLUDED.delivered_at`,
        [
          randomUUID(),
          input.resumeId,
          input.externalRef,
          JSON.stringify(input.requestPayload),
          input.responseStatus,
          input.responseBody.slice(0, 4000),
          input.attempts,
          input.deliveredAt,
        ],
      );

      await this.recomputeBatchCounts(client, input.batchId);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async recordDeliveryFailure(input: RecordDeliveryFailureInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE resumes
         SET status = $2,
             error_code = $3,
             attempts = attempts + $4,
             updated_at = NOW()
         WHERE id = $1
           AND status <> 'DELIVERED'`,
        [input.resumeId, input.targetStatus, input.errorCode, input.attempts],
      );

      if (input.requestPayload) {
        await client.query(
          `INSERT INTO deliveries (
             id, resume_id, external_ref, request_payload, response_status, response_body, attempts, delivered_at
           )
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NULL)
           ON CONFLICT (external_ref) DO UPDATE
           SET request_payload = EXCLUDED.request_payload,
               response_status = EXCLUDED.response_status,
               response_body = EXCLUDED.response_body,
               attempts = deliveries.attempts + EXCLUDED.attempts`,
          [
            randomUUID(),
            input.resumeId,
            input.externalRef,
            JSON.stringify(input.requestPayload),
            input.responseStatus ?? null,
            input.responseBody ? input.responseBody.slice(0, 4000) : null,
            input.attempts,
          ],
        );
      }

      await this.recomputeBatchCounts(client, input.batchId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    if (events.length === 0) return;

    await this.pool.query(
      `INSERT INTO events (event_id, resume_id, batch_id, client_id, event_type, payload, occurred_at)
       SELECT * FROM UNNEST(
         $1::uuid[],
         $2::uuid[],
         $3::uuid[],
         $4::uuid[],
         $5::text[],
         $6::jsonb[],
         $7::timestamptz[]
       )
       ON CONFLICT (event_id) DO NOTHING`,
      [
        events.map((e) => e.eventId),
        events.map((e) => e.payload.resumeId),
        events.map((e) => e.payload.batchId),
        events.map((e) => e.payload.clientId),
        events.map((e) => e.eventType),
        events.map((e) => JSON.stringify(e)),
        events.map((e) => e.occurredAt),
      ],
    );
  }

  private async recomputeBatchCounts(client: PoolClient, batchId: string): Promise<void> {
    await client.query(
      `UPDATE batches
       SET counts = sub.counts,
           status = CASE
             WHEN sub.total > 0 AND sub.delivered = sub.total THEN 'COMPLETED'
             WHEN sub.total > 0 AND (sub.delivered + sub.failed + sub.review) = sub.total AND sub.failed > 0 THEN 'COMPLETED_WITH_ERRORS'
             ELSE batches.status
           END,
           updated_at = NOW()
       FROM (
         SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
           COUNT(*) FILTER (WHERE status LIKE 'FAILED_%')::int AS failed,
           COUNT(*) FILTER (WHERE status = 'NEEDS_REVIEW')::int AS review,
           COALESCE((
             SELECT jsonb_object_agg(status, cnt)
             FROM (
               SELECT status, COUNT(*)::int AS cnt
               FROM resumes
               WHERE batch_id = $1
               GROUP BY status
             ) grouped
           ), '{}'::jsonb) AS counts
         FROM resumes
         WHERE batch_id = $1
       ) sub
       WHERE batches.id = $1`,
      [batchId],
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}

export class InMemoryDeliveryRepository implements DeliveryRepository {
  public readonly contexts = new Map<string, DeliveryContextRecord>();
  public readonly deliveries = new Map<string, RecordDeliverySuccessInput | RecordDeliveryFailureInput>();
  public readonly events: PlatformEvent[] = [];

  async getDeliveryContext(resumeId: string): Promise<DeliveryContextRecord | null> {
    return this.contexts.get(resumeId) ?? null;
  }

  async recordDeliverySuccess(input: RecordDeliverySuccessInput): Promise<boolean> {
    const ctx = this.contexts.get(input.resumeId);
    if (
      !ctx ||
      (ctx.status !== 'PARSED' &&
        ctx.status !== 'NEEDS_REVIEW' &&
        ctx.status !== 'FAILED_DELIVERY')
    ) {
      return false;
    }
    ctx.status = 'DELIVERED';
    ctx.alreadyDelivered = true;
    this.deliveries.set(input.externalRef, input);
    return true;
  }

  async recordDeliveryFailure(input: RecordDeliveryFailureInput): Promise<void> {
    const ctx = this.contexts.get(input.resumeId);
    if (!ctx || ctx.status === 'DELIVERED') return;
    ctx.status = input.targetStatus;
    this.deliveries.set(input.externalRef, input);
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
