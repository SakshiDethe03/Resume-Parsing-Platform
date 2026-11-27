import { randomUUID } from 'node:crypto';
import type {
  BatchResponse,
  BatchStatus,
  CreateBatchRequest,
  PlatformEvent,
  ResumeStatus,
  SupportedMimeType,
} from '@resume-platform/contracts';
import type { Pool, PoolClient } from 'pg';

export interface ResumeRecord {
  id: string;
  batchId: string;
  clientId: string;
  clientFileId: string;
  fileKey: string;
  fileName: string;
  mimeType: SupportedMimeType;
  sizeBytes: number;
  contentHash: string | null;
  status: ResumeStatus;
  errorCode: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateResumeBatchInput {
  id: string;
  batchId: string;
  clientId: string;
  clientFileId: string;
  fileKey: string;
  fileName: string;
  mimeType: SupportedMimeType;
  sizeBytes: number;
  contentHash: string | null;
}

export interface MarkUploadedInput {
  resumeId: string;
  contentHash?: string;
  sizeBytes?: number;
}

export interface IngestRepository {
  createBatch: (clientId: string, input: CreateBatchRequest) => Promise<BatchResponse>;
  getBatch: (clientId: string, batchId: string) => Promise<BatchResponse | null>;
  findExistingContentHashes: (clientId: string, hashes: string[]) => Promise<Set<string>>;
  insertResumesBatch: (batchId: string, rows: CreateResumeBatchInput[]) => Promise<void>;
  markResumesUploadedByIds: (
    batchId: string,
    clientId: string,
    items: MarkUploadedInput[],
  ) => Promise<ResumeRecord[]>;
  markResumeUploadedByFileKey: (
    fileKey: string,
    metadata?: { sizeBytes?: number },
  ) => Promise<ResumeRecord | null>;
  appendAuditEvents: (events: PlatformEvent[]) => Promise<void>;
  ping: () => Promise<boolean>;
}

function toBatchResponse(row: {
  id: string;
  client_id: string;
  sector: string;
  role_title: string;
  template_id: string;
  delivery: string;
  settings: BatchResponse['settings'];
  status: BatchStatus;
  total_files: number;
  counts: Record<string, number>;
  created_at: Date | string;
}): BatchResponse {
  return {
    id: row.id,
    clientId: row.client_id,
    sector: row.sector,
    roleTitle: row.role_title,
    templateId: row.template_id,
    delivery: row.delivery,
    settings: row.settings,
    status: row.status,
    totalFiles: Number(row.total_files),
    counts: row.counts ?? {},
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function toResumeRecord(row: {
  id: string;
  batch_id: string;
  client_id: string;
  client_file_id: string;
  file_key: string;
  file_name: string;
  mime: SupportedMimeType;
  size: string | number;
  content_hash: string | null;
  status: ResumeStatus;
  error_code: string | null;
  attempts: number;
  created_at: Date | string;
  updated_at: Date | string;
}): ResumeRecord {
  return {
    id: row.id,
    batchId: row.batch_id,
    clientId: row.client_id,
    clientFileId: row.client_file_id,
    fileKey: row.file_key,
    fileName: row.file_name,
    mimeType: row.mime,
    sizeBytes: Number(row.size),
    contentHash: row.content_hash,
    status: row.status,
    errorCode: row.error_code,
    attempts: Number(row.attempts),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export class PostgresIngestRepository implements IngestRepository {
  constructor(private readonly pool: Pool) {}

  async createBatch(clientId: string, input: CreateBatchRequest): Promise<BatchResponse> {
    const id = randomUUID();
    const result = await this.pool.query(
      `INSERT INTO batches (id, client_id, sector, role_title, template_id, delivery, settings, status, total_files, counts)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'CREATED', 0, '{}'::jsonb)
       RETURNING *`,
      [
        id,
        clientId,
        input.sector,
        input.roleTitle,
        input.templateId,
        input.delivery,
        JSON.stringify(input.settings),
      ],
    );
    return toBatchResponse(result.rows[0]);
  }

  async getBatch(clientId: string, batchId: string): Promise<BatchResponse | null> {
    const result = await this.pool.query(
      'SELECT * FROM batches WHERE id = $1 AND client_id = $2',
      [batchId, clientId],
    );
    if (result.rowCount === 0) {
      return null;
    }
    return toBatchResponse(result.rows[0]);
  }

  async findExistingContentHashes(clientId: string, hashes: string[]): Promise<Set<string>> {
    if (hashes.length === 0) {
      return new Set();
    }
    const result = await this.pool.query<{ content_hash: string }>(
      `SELECT DISTINCT content_hash
       FROM resumes
       WHERE client_id = $1
         AND content_hash = ANY($2::text[])
         AND status IN ('PARSED', 'DELIVERED')`,
      [clientId, hashes],
    );
    return new Set(result.rows.map((r) => r.content_hash));
  }

  async insertResumesBatch(batchId: string, rows: CreateResumeBatchInput[]): Promise<void> {
    if (rows.length === 0) return;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO resumes (id, batch_id, client_id, client_file_id, file_key, file_name, mime, size, content_hash, status)
         SELECT * FROM UNNEST(
           $1::uuid[],
           $2::uuid[],
           $3::uuid[],
           $4::text[],
           $5::text[],
           $6::text[],
           $7::text[],
           $8::bigint[],
           $9::text[],
           $10::text[]
         )`,
        [
          rows.map((r) => r.id),
          rows.map((r) => r.batchId),
          rows.map((r) => r.clientId),
          rows.map((r) => r.clientFileId),
          rows.map((r) => r.fileKey),
          rows.map((r) => r.fileName),
          rows.map((r) => r.mimeType),
          rows.map((r) => r.sizeBytes),
          rows.map((r) => r.contentHash),
          rows.map(() => 'PENDING_UPLOAD'),
        ],
      );

      await this.recomputeBatchCounts(client, batchId, 'UPLOADING');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async markResumesUploadedByIds(
    batchId: string,
    clientId: string,
    items: MarkUploadedInput[],
  ): Promise<ResumeRecord[]> {
    if (items.length === 0) return [];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE resumes AS r
         SET status = 'UPLOADED',
             content_hash = COALESCE(v.content_hash, r.content_hash),
             size = COALESCE(v.size_bytes, r.size),
             updated_at = NOW()
         FROM UNNEST($1::uuid[], $2::text[], $3::bigint[]) AS v(resume_id, content_hash, size_bytes)
         WHERE r.id = v.resume_id
           AND r.batch_id = $4
           AND r.client_id = $5
           AND r.status IN ('PENDING_UPLOAD', 'FAILED_UPLOAD')
         RETURNING r.*`,
        [
          items.map((i) => i.resumeId),
          items.map((i) => i.contentHash ?? null),
          items.map((i) => i.sizeBytes ?? null),
          batchId,
          clientId,
        ],
      );

      if (result.rowCount && result.rowCount > 0) {
        await this.recomputeBatchCounts(client, batchId, 'PROCESSING');
      }
      await client.query('COMMIT');
      return result.rows.map(toResumeRecord);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async markResumeUploadedByFileKey(
    fileKey: string,
    metadata?: { sizeBytes?: number },
  ): Promise<ResumeRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE resumes
         SET status = 'UPLOADED',
             size = COALESCE($2::bigint, size),
             updated_at = NOW()
         WHERE file_key = $1
           AND status IN ('PENDING_UPLOAD', 'FAILED_UPLOAD')
         RETURNING *`,
        [fileKey, metadata?.sizeBytes ?? null],
      );

      if (result.rowCount === 0) {
        await client.query('COMMIT');
        return null;
      }

      const record = toResumeRecord(result.rows[0]);
      await this.recomputeBatchCounts(client, record.batchId, 'PROCESSING');
      await client.query('COMMIT');
      return record;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    if (events.length === 0) return;

    const eventIds: string[] = [];
    const resumeIds: string[] = [];
    const batchIds: string[] = [];
    const clientIds: string[] = [];
    const eventTypes: string[] = [];
    const payloads: string[] = [];
    const occurredAts: string[] = [];

    for (const event of events) {
      eventIds.push(event.eventId);
      resumeIds.push(event.payload.resumeId);
      batchIds.push(event.payload.batchId);
      clientIds.push(event.payload.clientId);
      eventTypes.push(event.eventType);
      payloads.push(JSON.stringify(event));
      occurredAts.push(event.occurredAt);
    }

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
      [eventIds, resumeIds, batchIds, clientIds, eventTypes, payloads, occurredAts],
    );
  }

  private async recomputeBatchCounts(
    client: PoolClient,
    batchId: string,
    statusHint: BatchStatus,
  ): Promise<void> {
    await client.query(
      `UPDATE batches
       SET total_files = sub.total_files,
           counts = sub.counts,
           status = CASE WHEN status = 'CREATED' OR status = 'UPLOADING' THEN $2 ELSE status END,
           updated_at = NOW()
       FROM (
         SELECT
           COUNT(*)::int AS total_files,
           COALESCE(jsonb_object_agg(status, cnt), '{}'::jsonb) AS counts
         FROM (
           SELECT status, COUNT(*)::int AS cnt
           FROM resumes
           WHERE batch_id = $1
           GROUP BY status
         ) grouped
       ) sub
       WHERE batches.id = $1`,
      [batchId, statusHint],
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

/**
 * In-memory repository for fast unit/API testing without live Postgres.
 */
export class InMemoryIngestRepository implements IngestRepository {
  public readonly batches = new Map<string, BatchResponse>();
  public readonly resumes = new Map<string, ResumeRecord>();
  public readonly events: PlatformEvent[] = [];

  async createBatch(clientId: string, input: CreateBatchRequest): Promise<BatchResponse> {
    const batch: BatchResponse = {
      id: randomUUID(),
      clientId,
      sector: input.sector,
      roleTitle: input.roleTitle,
      templateId: input.templateId,
      delivery: input.delivery,
      settings: input.settings,
      status: 'CREATED',
      totalFiles: 0,
      counts: {},
      createdAt: new Date().toISOString(),
    };
    this.batches.set(batch.id, batch);
    return batch;
  }

  async getBatch(clientId: string, batchId: string): Promise<BatchResponse | null> {
    const batch = this.batches.get(batchId);
    if (!batch || batch.clientId !== clientId) {
      return null;
    }
    return batch;
  }

  async findExistingContentHashes(clientId: string, hashes: string[]): Promise<Set<string>> {
    const wanted = new Set(hashes);
    const matches = new Set<string>();
    for (const resume of this.resumes.values()) {
      if (
        resume.clientId === clientId &&
        resume.contentHash &&
        wanted.has(resume.contentHash) &&
        (resume.status === 'PARSED' || resume.status === 'DELIVERED')
      ) {
        matches.add(resume.contentHash);
      }
    }
    return matches;
  }

  async insertResumesBatch(batchId: string, rows: CreateResumeBatchInput[]): Promise<void> {
    const now = new Date().toISOString();
    for (const row of rows) {
      this.resumes.set(row.id, {
        ...row,
        status: 'PENDING_UPLOAD',
        errorCode: null,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
    }
    this.syncBatchCounts(batchId, 'UPLOADING');
  }

  async markResumesUploadedByIds(
    batchId: string,
    clientId: string,
    items: MarkUploadedInput[],
  ): Promise<ResumeRecord[]> {
    const updated: ResumeRecord[] = [];
    const now = new Date().toISOString();
    for (const item of items) {
      const existing = this.resumes.get(item.resumeId);
      if (
        existing &&
        existing.batchId === batchId &&
        existing.clientId === clientId &&
        (existing.status === 'PENDING_UPLOAD' || existing.status === 'FAILED_UPLOAD')
      ) {
        const next: ResumeRecord = {
          ...existing,
          status: 'UPLOADED',
          contentHash: item.contentHash ?? existing.contentHash,
          sizeBytes: item.sizeBytes ?? existing.sizeBytes,
          updatedAt: now,
        };
        this.resumes.set(next.id, next);
        updated.push(next);
      }
    }
    if (updated.length > 0) {
      this.syncBatchCounts(batchId, 'PROCESSING');
    }
    return updated;
  }

  async markResumeUploadedByFileKey(
    fileKey: string,
    metadata?: { sizeBytes?: number },
  ): Promise<ResumeRecord | null> {
    const now = new Date().toISOString();
    for (const resume of this.resumes.values()) {
      if (
        resume.fileKey === fileKey &&
        (resume.status === 'PENDING_UPLOAD' || resume.status === 'FAILED_UPLOAD')
      ) {
        const next: ResumeRecord = {
          ...resume,
          status: 'UPLOADED',
          sizeBytes: metadata?.sizeBytes ?? resume.sizeBytes,
          updatedAt: now,
        };
        this.resumes.set(next.id, next);
        this.syncBatchCounts(next.batchId, 'PROCESSING');
        return next;
      }
    }
    return null;
  }

  async appendAuditEvents(events: PlatformEvent[]): Promise<void> {
    const existingIds = new Set(this.events.map((e) => e.eventId));
    for (const event of events) {
      if (!existingIds.has(event.eventId)) {
        this.events.push(event);
      }
    }
  }

  private syncBatchCounts(batchId: string, statusHint: BatchStatus): void {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    const counts: Record<string, number> = {};
    let total = 0;
    for (const resume of this.resumes.values()) {
      if (resume.batchId === batchId) {
        total += 1;
        counts[resume.status] = (counts[resume.status] ?? 0) + 1;
      }
    }
    batch.totalFiles = total;
    batch.counts = counts;
    if (batch.status === 'CREATED' || batch.status === 'UPLOADING') {
      batch.status = statusHint;
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
