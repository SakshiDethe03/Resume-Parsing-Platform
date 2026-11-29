import type {
  BatchResponse,
  BatchStatus,
  ParsedResumePayload,
  PlatformEvent,
  ResumeStatus,
  SupportedMimeType,
} from '@resume-platform/contracts';
import type { Pool } from 'pg';

export interface BatchSummary extends BatchResponse {
  tokensIn: number;
  tokensOut: number;
  updatedAt: string;
}

export interface ResumeListItem {
  id: string;
  batchId: string;
  fileName: string;
  mimeType: SupportedMimeType;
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

export interface RetryTargetRecord {
  id: string;
  batchId: string;
  clientId: string;
  fileKey: string;
  fileName: string;
  mimeType: SupportedMimeType;
  sizeBytes: number;
  contentHash: string | null;
  status: ResumeStatus;
  rawTextRef: string | null;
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

export interface UpdateClientSettingsInput {
  evaloraApiKey?: string;
  defaults?: Partial<ClientSettingsView['defaults']>;
}

export interface StatusRepository {
  recordEvent: (event: PlatformEvent) => Promise<{ counts?: Record<string, number>; totalFiles?: number }>;
  listBatches: (clientId: string, options: { limit: number; offset: number }) => Promise<{ items: BatchSummary[]; total: number }>;
  getBatchSummary: (clientId: string, batchId: string) => Promise<BatchSummary | null>;
  listBatchResumes: (
    clientId: string,
    batchId: string,
    options: { status?: ResumeStatus; q?: string; limit: number; offset: number },
  ) => Promise<{ items: ResumeListItem[]; total: number }>;
  getResumeDetail: (clientId: string, resumeId: string) => Promise<ResumeDetailRecord | null>;
  updateParsedResume: (
    clientId: string,
    resumeId: string,
    parsedData: ParsedResumePayload,
  ) => Promise<{ status: ResumeStatus; batchId: string } | null>;
  listFailures: (
    clientId: string,
    options: { batchId?: string; limit: number; offset: number },
  ) => Promise<{ items: ResumeListItem[]; total: number }>;
  getResumesForRetry: (clientId: string, resumeIds: string[]) => Promise<RetryTargetRecord[]>;
  getClientSettings: (clientId: string) => Promise<ClientSettingsView | null>;
  updateClientSettings: (
    clientId: string,
    input: UpdateClientSettingsInput,
  ) => Promise<ClientSettingsView | null>;
  ping: () => Promise<boolean>;
}

function maskSecret(raw: string | null | undefined): string | null {
  if (!raw || raw.trim().length === 0) return null;
  const trimmed = raw.trim();
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(Math.min(12, trimmed.length - 4))}${trimmed.slice(-4)}`;
}

const DEFAULT_CLIENT_SETTINGS: ClientSettingsView['defaults'] = {
  sector: 'Technology',
  roleTitle: 'Software Engineer',
  templateId: 'default-swe',
  delivery: 'email',
  language: 'en',
  durationMinutes: 30,
};

export class PostgresStatusRepository implements StatusRepository {
  constructor(private readonly pool: Pool) {}

  async recordEvent(
    event: PlatformEvent,
  ): Promise<{ counts?: Record<string, number>; totalFiles?: number }> {
    await this.pool.query(
      `INSERT INTO events (event_id, resume_id, batch_id, client_id, event_type, payload, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
       ON CONFLICT (event_id) DO NOTHING`,
      [
        event.eventId,
        event.payload.resumeId,
        event.payload.batchId,
        event.payload.clientId,
        event.eventType,
        JSON.stringify(event),
        event.occurredAt,
      ],
    );

    const batchRes = await this.pool.query<{
      counts: Record<string, number>;
      total_files: number;
    }>('SELECT counts, total_files FROM batches WHERE id = $1', [event.payload.batchId]);
    const row = batchRes.rows[0];
    if (!row) return {};
    return {
      counts: row.counts ?? {},
      totalFiles: Number(row.total_files),
    };
  }

  async listBatches(
    clientId: string,
    options: { limit: number; offset: number },
  ): Promise<{ items: BatchSummary[]; total: number }> {
    const countRes = await this.pool.query<{ total: number }>(
      'SELECT COUNT(*)::int AS total FROM batches WHERE client_id = $1',
      [clientId],
    );

    const res = await this.pool.query<{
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
      updated_at: Date | string;
      tokens_in: string | number;
      tokens_out: string | number;
    }>(
      `SELECT
         b.*,
         COALESCE(SUM(pr.tokens_in), 0)::bigint AS tokens_in,
         COALESCE(SUM(pr.tokens_out), 0)::bigint AS tokens_out
       FROM batches b
       LEFT JOIN resumes r ON r.batch_id = b.id
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE b.client_id = $1
       GROUP BY b.id
       ORDER BY b.created_at DESC
       LIMIT $2 OFFSET $3`,
      [clientId, options.limit, options.offset],
    );

    return {
      total: countRes.rows[0]?.total ?? 0,
      items: res.rows.map((row) => ({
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
        tokensIn: Number(row.tokens_in ?? 0),
        tokensOut: Number(row.tokens_out ?? 0),
        createdAt:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
    };
  }

  async getBatchSummary(clientId: string, batchId: string): Promise<BatchSummary | null> {
    const res = await this.pool.query<{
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
      updated_at: Date | string;
      tokens_in: string | number;
      tokens_out: string | number;
    }>(
      `SELECT
         b.*,
         COALESCE(SUM(pr.tokens_in), 0)::bigint AS tokens_in,
         COALESCE(SUM(pr.tokens_out), 0)::bigint AS tokens_out
       FROM batches b
       LEFT JOIN resumes r ON r.batch_id = b.id
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE b.id = $1 AND b.client_id = $2
       GROUP BY b.id`,
      [batchId, clientId],
    );

    const row = res.rows[0];
    if (!row) return null;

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
      tokensIn: Number(row.tokens_in ?? 0),
      tokensOut: Number(row.tokens_out ?? 0),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  async listBatchResumes(
    clientId: string,
    batchId: string,
    options: { status?: ResumeStatus; q?: string; limit: number; offset: number },
  ): Promise<{ items: ResumeListItem[]; total: number }> {
    const conditions = ['r.client_id = $1', 'r.batch_id = $2'];
    const params: unknown[] = [clientId, batchId];
    let idx = 3;

    if (options.status) {
      conditions.push(`r.status = $${idx}`);
      params.push(options.status);
      idx += 1;
    }

    if (options.q && options.q.trim().length > 0) {
      const pattern = `%${options.q.trim()}%`;
      conditions.push(
        `(r.file_name ILIKE $${idx} OR pr.parsed_json->'candidate'->>'name' ILIKE $${idx} OR pr.parsed_json->'candidate'->>'email' ILIKE $${idx})`,
      );
      params.push(pattern);
      idx += 1;
    }

    const whereSql = conditions.join(' AND ');

    const countRes = await this.pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM resumes r
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE ${whereSql}`,
      params,
    );

    const listRes = await this.pool.query<{
      id: string;
      batch_id: string;
      file_name: string;
      mime: SupportedMimeType;
      size: string | number;
      status: ResumeStatus;
      error_code: string | null;
      attempts: number;
      candidate_name: string | null;
      candidate_email: string | null;
      confidence: string | number | null;
      model: string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT
         r.id,
         r.batch_id,
         r.file_name,
         r.mime,
         r.size,
         r.status,
         r.error_code,
         r.attempts,
         pr.parsed_json->'candidate'->>'name' AS candidate_name,
         pr.parsed_json->'candidate'->>'email' AS candidate_email,
         pr.confidence,
         pr.model,
         r.created_at,
         r.updated_at
       FROM resumes r
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE ${whereSql}
       ORDER BY r.created_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, options.limit, options.offset],
    );

    return {
      total: countRes.rows[0]?.total ?? 0,
      items: listRes.rows.map((row) => ({
        id: row.id,
        batchId: row.batch_id,
        fileName: row.file_name,
        mimeType: row.mime,
        sizeBytes: Number(row.size),
        status: row.status,
        errorCode: row.error_code,
        attempts: Number(row.attempts),
        candidateName: row.candidate_name,
        candidateEmail: row.candidate_email,
        confidence: row.confidence !== null ? Number(row.confidence) : null,
        model: row.model,
        createdAt:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
    };
  }

  async getResumeDetail(clientId: string, resumeId: string): Promise<ResumeDetailRecord | null> {
    const res = await this.pool.query<{
      id: string;
      batch_id: string;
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
      raw_text_ref: string | null;
      parsed_json: ParsedResumePayload | null;
      confidence: string | number | null;
      model: string | null;
      external_ref: string | null;
      response_status: number | null;
      response_body: string | null;
      delivery_attempts: number | null;
      delivered_at: Date | string | null;
    }>(
      `SELECT
         r.*,
         pr.raw_text_ref,
         pr.parsed_json,
         pr.confidence,
         pr.model,
         d.external_ref,
         d.response_status,
         d.response_body,
         d.attempts AS delivery_attempts,
         d.delivered_at
       FROM resumes r
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       LEFT JOIN deliveries d ON d.resume_id = r.id
       WHERE r.id = $1 AND r.client_id = $2
       LIMIT 1`,
      [resumeId, clientId],
    );

    const row = res.rows[0];
    if (!row) return null;

    const eventsRes = await this.pool.query<{
      event_id: string;
      event_type: string;
      occurred_at: Date | string;
      payload: unknown;
    }>(
      `SELECT event_id, event_type, occurred_at, payload
       FROM events
       WHERE resume_id = $1 AND client_id = $2
       ORDER BY occurred_at ASC`,
      [resumeId, clientId],
    );

    return {
      id: row.id,
      batchId: row.batch_id,
      fileKey: row.file_key,
      fileName: row.file_name,
      mimeType: row.mime,
      sizeBytes: Number(row.size),
      contentHash: row.content_hash,
      status: row.status,
      errorCode: row.error_code,
      attempts: Number(row.attempts),
      candidateName: row.parsed_json?.candidate.name ?? null,
      candidateEmail: row.parsed_json?.candidate.email ?? null,
      confidence: row.confidence !== null ? Number(row.confidence) : null,
      model: row.model,
      rawTextRef: row.raw_text_ref,
      parsedData: row.parsed_json,
      delivery: row.external_ref
        ? {
            externalRef: row.external_ref,
            responseStatus: row.response_status,
            responseBody: row.response_body,
            attempts: Number(row.delivery_attempts ?? 0),
            deliveredAt:
              row.delivered_at instanceof Date
                ? row.delivered_at.toISOString()
                : row.delivered_at
                  ? String(row.delivered_at)
                  : null,
          }
        : null,
      events: eventsRes.rows.map((ev) => ({
        eventId: ev.event_id,
        eventType: ev.event_type,
        occurredAt:
          ev.occurred_at instanceof Date ? ev.occurred_at.toISOString() : String(ev.occurred_at),
        payload: ev.payload,
      })),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  async updateParsedResume(
    clientId: string,
    resumeId: string,
    parsedData: ParsedResumePayload,
  ): Promise<{ status: ResumeStatus; batchId: string } | null> {
    const hasEmail = Boolean(parsedData.candidate.email?.trim());
    const nextStatus: ResumeStatus = hasEmail ? 'PARSED' : 'NEEDS_REVIEW';
    const nextError = hasEmail ? null : 'MISSING_EMAIL';

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{ batch_id: string }>(
        `UPDATE resumes
         SET status = $3,
             error_code = $4,
             updated_at = NOW()
         WHERE id = $1 AND client_id = $2 AND status <> 'DELIVERED'
         RETURNING batch_id`,
        [resumeId, clientId, nextStatus, nextError],
      );

      const batchId = res.rows[0]?.batch_id;
      if (!batchId) {
        await client.query('COMMIT');
        return null;
      }

      await client.query(
        `INSERT INTO parsed_resumes (resume_id, raw_text_ref, parsed_json, model, tokens_in, tokens_out, confidence, schema_version)
         VALUES ($1, 'manual-edit', $2::jsonb, 'manual-edit', 0, 0, 1.0, '1.0.0')
         ON CONFLICT (resume_id) DO UPDATE
         SET parsed_json = EXCLUDED.parsed_json,
             updated_at = NOW()`,
        [resumeId, JSON.stringify(parsedData)],
      );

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

      await client.query('COMMIT');
      return { status: nextStatus, batchId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listFailures(
    clientId: string,
    options: { batchId?: string; limit: number; offset: number },
  ): Promise<{ items: ResumeListItem[]; total: number }> {
    const conditions = [
      'r.client_id = $1',
      "(r.status LIKE 'FAILED_%' OR r.status = 'NEEDS_REVIEW')",
    ];
    const params: unknown[] = [clientId];
    let idx = 2;

    if (options.batchId) {
      conditions.push(`r.batch_id = $${idx}`);
      params.push(options.batchId);
      idx += 1;
    }

    const whereSql = conditions.join(' AND ');
    const countRes = await this.pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM resumes r WHERE ${whereSql}`,
      params,
    );

    const listRes = await this.pool.query<{
      id: string;
      batch_id: string;
      file_name: string;
      mime: SupportedMimeType;
      size: string | number;
      status: ResumeStatus;
      error_code: string | null;
      attempts: number;
      candidate_name: string | null;
      candidate_email: string | null;
      confidence: string | number | null;
      model: string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT
         r.id,
         r.batch_id,
         r.file_name,
         r.mime,
         r.size,
         r.status,
         r.error_code,
         r.attempts,
         pr.parsed_json->'candidate'->>'name' AS candidate_name,
         pr.parsed_json->'candidate'->>'email' AS candidate_email,
         pr.confidence,
         pr.model,
         r.created_at,
         r.updated_at
       FROM resumes r
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE ${whereSql}
       ORDER BY r.updated_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, options.limit, options.offset],
    );

    return {
      total: countRes.rows[0]?.total ?? 0,
      items: listRes.rows.map((row) => ({
        id: row.id,
        batchId: row.batch_id,
        fileName: row.file_name,
        mimeType: row.mime,
        sizeBytes: Number(row.size),
        status: row.status,
        errorCode: row.error_code,
        attempts: Number(row.attempts),
        candidateName: row.candidate_name,
        candidateEmail: row.candidate_email,
        confidence: row.confidence !== null ? Number(row.confidence) : null,
        model: row.model,
        createdAt:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
    };
  }

  async getResumesForRetry(clientId: string, resumeIds: string[]): Promise<RetryTargetRecord[]> {
    if (resumeIds.length === 0) return [];
    const res = await this.pool.query<{
      id: string;
      batch_id: string;
      client_id: string;
      file_key: string;
      file_name: string;
      mime: SupportedMimeType;
      size: string | number;
      content_hash: string | null;
      status: ResumeStatus;
      raw_text_ref: string | null;
    }>(
      `SELECT
         r.id,
         r.batch_id,
         r.client_id,
         r.file_key,
         r.file_name,
         r.mime,
         r.size,
         r.content_hash,
         r.status,
         pr.raw_text_ref
       FROM resumes r
       LEFT JOIN parsed_resumes pr ON pr.resume_id = r.id
       WHERE r.client_id = $1 AND r.id = ANY($2::uuid[])`,
      [clientId, resumeIds],
    );

    return res.rows.map((row) => ({
      id: row.id,
      batchId: row.batch_id,
      clientId: row.client_id,
      fileKey: row.file_key,
      fileName: row.file_name,
      mimeType: row.mime,
      sizeBytes: Number(row.size),
      contentHash: row.content_hash,
      status: row.status,
      rawTextRef: row.raw_text_ref,
    }));
  }

  async getClientSettings(clientId: string): Promise<ClientSettingsView | null> {
    const res = await this.pool.query<{
      id: string;
      name: string;
      evalora_api_key_ref: string | null;
      defaults: Partial<ClientSettingsView['defaults']> | null;
    }>('SELECT id, name, evalora_api_key_ref, defaults FROM clients WHERE id = $1', [clientId]);
    const row = res.rows[0];
    if (!row) return null;

    return {
      clientId: row.id,
      name: row.name,
      hasEvaloraApiKey: Boolean(row.evalora_api_key_ref),
      evaloraApiKeyMasked: maskSecret(row.evalora_api_key_ref),
      defaults: { ...DEFAULT_CLIENT_SETTINGS, ...(row.defaults ?? {}) },
    };
  }

  async updateClientSettings(
    clientId: string,
    input: UpdateClientSettingsInput,
  ): Promise<ClientSettingsView | null> {
    const existing = await this.getClientSettings(clientId);
    if (!existing) return null;

    const mergedDefaults = { ...existing.defaults, ...(input.defaults ?? {}) };
    const res = await this.pool.query<{
      id: string;
      name: string;
      evalora_api_key_ref: string | null;
      defaults: ClientSettingsView['defaults'];
    }>(
      `UPDATE clients
       SET evalora_api_key_ref = COALESCE($2, evalora_api_key_ref),
           defaults = $3::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, name, evalora_api_key_ref, defaults`,
      [clientId, input.evaloraApiKey?.trim() || null, JSON.stringify(mergedDefaults)],
    );

    const row = res.rows[0];
    if (!row) return null;
    return {
      clientId: row.id,
      name: row.name,
      hasEvaloraApiKey: Boolean(row.evalora_api_key_ref),
      evaloraApiKeyMasked: maskSecret(row.evalora_api_key_ref),
      defaults: { ...DEFAULT_CLIENT_SETTINGS, ...row.defaults },
    };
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

export class InMemoryStatusRepository implements StatusRepository {
  public readonly batches = new Map<string, BatchSummary>();
  public readonly resumes = new Map<string, ResumeDetailRecord & { clientId: string }>();
  public readonly settings = new Map<string, { name: string; evaloraApiKey: string | null; defaults: ClientSettingsView['defaults'] }>();
  public readonly events: PlatformEvent[] = [];

  async recordEvent(
    event: PlatformEvent,
  ): Promise<{ counts?: Record<string, number>; totalFiles?: number }> {
    this.events.push(event);
    const batch = this.batches.get(event.payload.batchId);
    return batch ? { counts: batch.counts, totalFiles: batch.totalFiles } : {};
  }

  async listBatches(
    clientId: string,
    options: { limit: number; offset: number },
  ): Promise<{ items: BatchSummary[]; total: number }> {
    const all = Array.from(this.batches.values()).filter((b) => b.clientId === clientId);
    return {
      total: all.length,
      items: all.slice(options.offset, options.offset + options.limit),
    };
  }

  async getBatchSummary(clientId: string, batchId: string): Promise<BatchSummary | null> {
    const batch = this.batches.get(batchId);
    if (!batch || batch.clientId !== clientId) return null;
    return batch;
  }

  async listBatchResumes(
    clientId: string,
    batchId: string,
    options: { status?: ResumeStatus; q?: string; limit: number; offset: number },
  ): Promise<{ items: ResumeListItem[]; total: number }> {
    const query = options.q?.trim().toLowerCase();
    const filtered = Array.from(this.resumes.values()).filter((r) => {
      if (r.clientId !== clientId || r.batchId !== batchId) return false;
      if (options.status && r.status !== options.status) return false;
      if (query) {
        const hay = `${r.fileName} ${r.candidateName ?? ''} ${r.candidateEmail ?? ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
    return {
      total: filtered.length,
      items: filtered.slice(options.offset, options.offset + options.limit),
    };
  }

  async getResumeDetail(clientId: string, resumeId: string): Promise<ResumeDetailRecord | null> {
    const r = this.resumes.get(resumeId);
    if (!r || r.clientId !== clientId) return null;
    return r;
  }

  async updateParsedResume(
    clientId: string,
    resumeId: string,
    parsedData: ParsedResumePayload,
  ): Promise<{ status: ResumeStatus; batchId: string } | null> {
    const r = this.resumes.get(resumeId);
    if (!r || r.clientId !== clientId || r.status === 'DELIVERED') return null;

    const hasEmail = Boolean(parsedData.candidate.email?.trim());
    r.parsedData = parsedData;
    r.candidateName = parsedData.candidate.name;
    r.candidateEmail = parsedData.candidate.email ?? null;
    r.status = hasEmail ? 'PARSED' : 'NEEDS_REVIEW';
    r.errorCode = hasEmail ? null : 'MISSING_EMAIL';
    r.updatedAt = new Date().toISOString();
    return { status: r.status, batchId: r.batchId };
  }

  async listFailures(
    clientId: string,
    options: { batchId?: string; limit: number; offset: number },
  ): Promise<{ items: ResumeListItem[]; total: number }> {
    const filtered = Array.from(this.resumes.values()).filter((r) => {
      if (r.clientId !== clientId) return false;
      if (options.batchId && r.batchId !== options.batchId) return false;
      return r.status.startsWith('FAILED_') || r.status === 'NEEDS_REVIEW';
    });
    return {
      total: filtered.length,
      items: filtered.slice(options.offset, options.offset + options.limit),
    };
  }

  async getResumesForRetry(clientId: string, resumeIds: string[]): Promise<RetryTargetRecord[]> {
    const wanted = new Set(resumeIds);
    return Array.from(this.resumes.values())
      .filter((r) => r.clientId === clientId && wanted.has(r.id))
      .map((r) => ({
        id: r.id,
        batchId: r.batchId,
        clientId: r.clientId,
        fileKey: r.fileKey,
        fileName: r.fileName,
        mimeType: r.mimeType,
        sizeBytes: r.sizeBytes,
        contentHash: r.contentHash,
        status: r.status,
        rawTextRef: r.rawTextRef,
      }));
  }

  async getClientSettings(clientId: string): Promise<ClientSettingsView | null> {
    const s = this.settings.get(clientId);
    if (!s) return null;
    return {
      clientId,
      name: s.name,
      hasEvaloraApiKey: Boolean(s.evaloraApiKey),
      evaloraApiKeyMasked: maskSecret(s.evaloraApiKey),
      defaults: s.defaults,
    };
  }

  async updateClientSettings(
    clientId: string,
    input: UpdateClientSettingsInput,
  ): Promise<ClientSettingsView | null> {
    const existing = this.settings.get(clientId);
    if (!existing) return null;
    if (input.evaloraApiKey?.trim()) {
      existing.evaloraApiKey = input.evaloraApiKey.trim();
    }
    if (input.defaults) {
      existing.defaults = { ...existing.defaults, ...input.defaults };
    }
    return this.getClientSettings(clientId);
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
