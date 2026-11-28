import type {
  ParsedResumePayload,
  PlatformEvent,
  ResumeStatus,
} from '@resume-platform/contracts';
import type { Pool, PoolClient } from 'pg';

export interface AiExtractResumeState {
  id: string;
  batchId: string;
  clientId: string;
  status: ResumeStatus;
}

export interface SaveAiExtractResultInput {
  resumeId: string;
  batchId: string;
  rawTextRef: string;
  parsedData: ParsedResumePayload;
  model: string;
  tokensIn: number;
  tokensOut: number;
  confidence: number;
  schemaVersion: string;
  status: 'PARSED' | 'NEEDS_REVIEW';
  errorCode?: string | null;
}

export interface AiExtractRepository {
  getResumeState: (resumeId: string) => Promise<AiExtractResumeState | null>;
  saveParsedResult: (input: SaveAiExtractResultInput) => Promise<boolean>;
  markExtractFailed: (input: {
    resumeId: string;
    batchId: string;
    errorCode: string;
  }) => Promise<void>;
  appendAuditEvents: (events: PlatformEvent[]) => Promise<void>;
  ping: () => Promise<boolean>;
}

export class PostgresAiExtractRepository implements AiExtractRepository {
  constructor(private readonly pool: Pool) {}

  async getResumeState(resumeId: string): Promise<AiExtractResumeState | null> {
    const res = await this.pool.query<{
      id: string;
      batch_id: string;
      client_id: string;
      status: ResumeStatus;
    }>('SELECT id, batch_id, client_id, status FROM resumes WHERE id = $1', [resumeId]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      batchId: row.batch_id,
      clientId: row.client_id,
      status: row.status,
    };
  }

  async saveParsedResult(input: SaveAiExtractResultInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE resumes
         SET status = $2,
             error_code = $3,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('TEXT_EXTRACTED', 'UPLOADED', 'FAILED_EXTRACT')
         RETURNING id`,
        [input.resumeId, input.status, input.errorCode ?? null],
      );

      if (!updated.rowCount || updated.rowCount === 0) {
        await client.query('COMMIT');
        return false;
      }

      await client.query(
        `INSERT INTO parsed_resumes (
           resume_id, raw_text_ref, parsed_json, model, tokens_in, tokens_out, confidence, schema_version
         )
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)
         ON CONFLICT (resume_id) DO UPDATE
         SET raw_text_ref = EXCLUDED.raw_text_ref,
             parsed_json = EXCLUDED.parsed_json,
             model = EXCLUDED.model,
             tokens_in = EXCLUDED.tokens_in,
             tokens_out = EXCLUDED.tokens_out,
             confidence = EXCLUDED.confidence,
             schema_version = EXCLUDED.schema_version,
             updated_at = NOW()`,
        [
          input.resumeId,
          input.rawTextRef,
          JSON.stringify(input.parsedData),
          input.model,
          input.tokensIn,
          input.tokensOut,
          input.confidence,
          input.schemaVersion,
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

  async markExtractFailed(input: {
    resumeId: string;
    batchId: string;
    errorCode: string;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE resumes
         SET status = 'FAILED_EXTRACT',
             error_code = $2,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('TEXT_EXTRACTED', 'UPLOADED', 'FAILED_EXTRACT')`,
        [input.resumeId, input.errorCode],
      );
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
           updated_at = NOW()
       FROM (
         SELECT COALESCE(jsonb_object_agg(status, cnt), '{}'::jsonb) AS counts
         FROM (
           SELECT status, COUNT(*)::int AS cnt
           FROM resumes
           WHERE batch_id = $1
           GROUP BY status
         ) grouped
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

export class InMemoryAiExtractRepository implements AiExtractRepository {
  public readonly resumes = new Map<
    string,
    AiExtractResumeState & { errorCode?: string | null }
  >();
  public readonly parsedResumes = new Map<string, SaveAiExtractResultInput>();
  public readonly events: PlatformEvent[] = [];

  async getResumeState(resumeId: string): Promise<AiExtractResumeState | null> {
    const found = this.resumes.get(resumeId);
    if (!found) return null;
    return {
      id: found.id,
      batchId: found.batchId,
      clientId: found.clientId,
      status: found.status,
    };
  }

  async saveParsedResult(input: SaveAiExtractResultInput): Promise<boolean> {
    const resume = this.resumes.get(input.resumeId);
    if (
      !resume ||
      (resume.status !== 'TEXT_EXTRACTED' &&
        resume.status !== 'UPLOADED' &&
        resume.status !== 'FAILED_EXTRACT')
    ) {
      return false;
    }
    resume.status = input.status;
    resume.errorCode = input.errorCode ?? null;
    this.parsedResumes.set(input.resumeId, input);
    return true;
  }

  async markExtractFailed(input: {
    resumeId: string;
    batchId: string;
    errorCode: string;
  }): Promise<void> {
    const resume = this.resumes.get(input.resumeId);
    if (!resume) return;
    resume.status = 'FAILED_EXTRACT';
    resume.errorCode = input.errorCode;
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
