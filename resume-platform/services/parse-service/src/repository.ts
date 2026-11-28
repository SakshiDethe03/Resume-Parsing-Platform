import type {
  ParsedResumePayload,
  PlatformEvent,
  ResumeStatus,
} from '@resume-platform/contracts';
import type { Pool, PoolClient } from 'pg';

export interface ReusableParsedRecord {
  kind: 'parsed';
  rawTextRef: string;
  parsedData: ParsedResumePayload;
  model: string;
  confidence: number;
  schemaVersion: string;
}

export interface ReusableTextRecord {
  kind: 'text';
  rawTextRef: string;
  charCount: number;
}

export type ReusableContentResult = ReusableParsedRecord | ReusableTextRecord | null;

export interface ParseResumeState {
  id: string;
  batchId: string;
  clientId: string;
  status: ResumeStatus;
  contentHash: string | null;
}

export interface SaveParsedDedupeInput {
  resumeId: string;
  batchId: string;
  clientId: string;
  contentHash: string;
  rawTextRef: string;
  parsedData: ParsedResumePayload;
  model: string;
  confidence: number;
  schemaVersion: string;
  status: 'PARSED' | 'NEEDS_REVIEW';
}

export interface ParseRepository {
  getResumeState: (resumeId: string) => Promise<ParseResumeState | null>;
  findReusableByContentHash: (
    clientId: string,
    contentHash: string,
    excludeResumeId: string,
  ) => Promise<ReusableContentResult>;
  markTextExtracted: (input: {
    resumeId: string;
    batchId: string;
    contentHash: string;
  }) => Promise<boolean>;
  saveDedupedParsedResume: (input: SaveParsedDedupeInput) => Promise<boolean>;
  markParseFailed: (input: {
    resumeId: string;
    batchId: string;
    contentHash?: string;
    errorCode: string;
  }) => Promise<void>;
  appendAuditEvents: (events: PlatformEvent[]) => Promise<void>;
  ping: () => Promise<boolean>;
}

export class PostgresParseRepository implements ParseRepository {
  constructor(private readonly pool: Pool) {}

  async getResumeState(resumeId: string): Promise<ParseResumeState | null> {
    const result = await this.pool.query<{
      id: string;
      batch_id: string;
      client_id: string;
      status: ResumeStatus;
      content_hash: string | null;
    }>('SELECT id, batch_id, client_id, status, content_hash FROM resumes WHERE id = $1', [
      resumeId,
    ]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      batchId: row.batch_id,
      clientId: row.client_id,
      status: row.status,
      contentHash: row.content_hash,
    };
  }

  async findReusableByContentHash(
    clientId: string,
    contentHash: string,
    excludeResumeId: string,
  ): Promise<ReusableContentResult> {
    const parsedRes = await this.pool.query<{
      raw_text_ref: string;
      parsed_json: ParsedResumePayload;
      model: string;
      confidence: string | number;
      schema_version: string;
    }>(
      `SELECT pr.raw_text_ref, pr.parsed_json, pr.model, pr.confidence, pr.schema_version
       FROM resumes r
       INNER JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE r.client_id = $1
         AND r.content_hash = $2
         AND r.id <> $3
         AND r.status IN ('PARSED', 'DELIVERED')
       ORDER BY r.updated_at DESC
       LIMIT 1`,
      [clientId, contentHash, excludeResumeId],
    );

    const parsedRow = parsedRes.rows[0];
    if (parsedRow) {
      return {
        kind: 'parsed',
        rawTextRef: parsedRow.raw_text_ref,
        parsedData: parsedRow.parsed_json,
        model: parsedRow.model,
        confidence: Number(parsedRow.confidence),
        schemaVersion: parsedRow.schema_version,
      };
    }

    const eventRes = await this.pool.query<{ payload: { payload?: { rawTextRef?: string; charCount?: number } } }>(
      `SELECT e.payload
       FROM resumes r
       INNER JOIN events e ON e.resume_id = r.id
       WHERE r.client_id = $1
         AND r.content_hash = $2
         AND r.id <> $3
         AND r.status = 'TEXT_EXTRACTED'
         AND e.event_type = 'resume.text_extracted'
       ORDER BY e.occurred_at DESC
       LIMIT 1`,
      [clientId, contentHash, excludeResumeId],
    );

    const textPayload = eventRes.rows[0]?.payload?.payload;
    if (textPayload?.rawTextRef) {
      return {
        kind: 'text',
        rawTextRef: textPayload.rawTextRef,
        charCount: Number(textPayload.charCount ?? 0),
      };
    }

    return null;
  }

  async markTextExtracted(input: {
    resumeId: string;
    batchId: string;
    contentHash: string;
  }): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `UPDATE resumes
         SET status = 'TEXT_EXTRACTED',
             content_hash = $2,
             error_code = NULL,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('PENDING_UPLOAD', 'UPLOADED', 'FAILED_PARSE')
         RETURNING id`,
        [input.resumeId, input.contentHash],
      );
      if (res.rowCount && res.rowCount > 0) {
        await this.recomputeBatchCounts(client, input.batchId);
        await client.query('COMMIT');
        return true;
      }
      await client.query('COMMIT');
      return false;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async saveDedupedParsedResume(input: SaveParsedDedupeInput): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `UPDATE resumes
         SET status = $2,
             content_hash = $3,
             error_code = NULL,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('PENDING_UPLOAD', 'UPLOADED', 'FAILED_PARSE')
         RETURNING id`,
        [input.resumeId, input.status, input.contentHash],
      );
      if (!res.rowCount || res.rowCount === 0) {
        await client.query('COMMIT');
        return false;
      }

      await client.query(
        `INSERT INTO parsed_resumes (resume_id, raw_text_ref, parsed_json, model, tokens_in, tokens_out, confidence, schema_version)
         VALUES ($1, $2, $3::jsonb, $4, 0, 0, $5, $6)
         ON CONFLICT (resume_id) DO UPDATE
         SET raw_text_ref = EXCLUDED.raw_text_ref,
             parsed_json = EXCLUDED.parsed_json,
             model = EXCLUDED.model,
             confidence = EXCLUDED.confidence,
             schema_version = EXCLUDED.schema_version,
             updated_at = NOW()`,
        [
          input.resumeId,
          input.rawTextRef,
          JSON.stringify(input.parsedData),
          input.model,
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

  async markParseFailed(input: {
    resumeId: string;
    batchId: string;
    contentHash?: string;
    errorCode: string;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE resumes
         SET status = 'FAILED_PARSE',
             content_hash = COALESCE($2, content_hash),
             error_code = $3,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('PENDING_UPLOAD', 'UPLOADED', 'FAILED_PARSE')`,
        [input.resumeId, input.contentHash ?? null, input.errorCode],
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

export class InMemoryParseRepository implements ParseRepository {
  public readonly resumes = new Map<string, ParseResumeState & { errorCode?: string | null }>();
  public readonly parsedResumes = new Map<
    string,
    {
      rawTextRef: string;
      parsedData: ParsedResumePayload;
      model: string;
      confidence: number;
      schemaVersion: string;
    }
  >();
  public readonly rawTextRefs = new Map<string, { rawTextRef: string; charCount: number }>();
  public readonly events: PlatformEvent[] = [];

  async getResumeState(resumeId: string): Promise<ParseResumeState | null> {
    const found = this.resumes.get(resumeId);
    if (!found) return null;
    return {
      id: found.id,
      batchId: found.batchId,
      clientId: found.clientId,
      status: found.status,
      contentHash: found.contentHash,
    };
  }

  async findReusableByContentHash(
    clientId: string,
    contentHash: string,
    excludeResumeId: string,
  ): Promise<ReusableContentResult> {
    for (const resume of this.resumes.values()) {
      if (
        resume.clientId === clientId &&
        resume.contentHash === contentHash &&
        resume.id !== excludeResumeId
      ) {
        if (resume.status === 'PARSED' || resume.status === 'DELIVERED') {
          const parsed = this.parsedResumes.get(resume.id);
          if (parsed) {
            return { kind: 'parsed', ...parsed };
          }
        }
        if (resume.status === 'TEXT_EXTRACTED') {
          const textInfo = this.rawTextRefs.get(resume.id);
          if (textInfo) {
            return { kind: 'text', ...textInfo };
          }
        }
      }
    }
    return null;
  }

  async markTextExtracted(input: {
    resumeId: string;
    batchId: string;
    contentHash: string;
  }): Promise<boolean> {
    const resume = this.resumes.get(input.resumeId);
    if (
      !resume ||
      (resume.status !== 'PENDING_UPLOAD' &&
        resume.status !== 'UPLOADED' &&
        resume.status !== 'FAILED_PARSE')
    ) {
      return false;
    }
    resume.status = 'TEXT_EXTRACTED';
    resume.contentHash = input.contentHash;
    resume.errorCode = null;
    return true;
  }

  async saveDedupedParsedResume(input: SaveParsedDedupeInput): Promise<boolean> {
    const resume = this.resumes.get(input.resumeId);
    if (
      !resume ||
      (resume.status !== 'PENDING_UPLOAD' &&
        resume.status !== 'UPLOADED' &&
        resume.status !== 'FAILED_PARSE')
    ) {
      return false;
    }
    resume.status = input.status;
    resume.contentHash = input.contentHash;
    resume.errorCode = null;
    this.parsedResumes.set(input.resumeId, {
      rawTextRef: input.rawTextRef,
      parsedData: input.parsedData,
      model: input.model,
      confidence: input.confidence,
      schemaVersion: input.schemaVersion,
    });
    return true;
  }

  async markParseFailed(input: {
    resumeId: string;
    batchId: string;
    contentHash?: string;
    errorCode: string;
  }): Promise<void> {
    const resume = this.resumes.get(input.resumeId);
    if (!resume) return;
    resume.status = 'FAILED_PARSE';
    if (input.contentHash) {
      resume.contentHash = input.contentHash;
    }
    resume.errorCode = input.errorCode;
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    for (const event of events) {
      this.events.push(event);
      if (event.eventType === 'resume.text_extracted') {
        this.rawTextRefs.set(event.payload.resumeId, {
          rawTextRef: event.payload.rawTextRef,
          charCount: event.payload.charCount,
        });
      }
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
