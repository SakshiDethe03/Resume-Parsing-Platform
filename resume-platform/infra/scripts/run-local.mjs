#!/usr/bin/env node
/**
 * Zero-Docker local full-stack runner.
 * Boots all 6 platform microservices + Mock Evalora + local GCS HTTP endpoint
 * backed by shared in-memory repositories and the configured OpenRouter/Mock LLM.
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { URL } from 'node:url';

import {
  createLogger,
  loadDotenvIfPresent,
  registerGracefulShutdown,
} from '../../packages/config/dist/index.js';
import { TOPICS, buildEventEnvelope } from '../../packages/contracts/dist/index.js';
import {
  MockLlmProvider,
  OpenRouterClient,
  ResumeLlmExtractor,
} from '../../packages/llm/dist/index.js';
import { InMemoryQueueClient } from '../../packages/queue/dist/index.js';

import { createIngestApp } from '../../services/ingest-service/dist/app.js';
import { GcsStorageUrlProvider } from '../../services/ingest-service/dist/storage.js';
import { WorkerPoolTextExtractor } from '../../services/parse-service/dist/extractor.js';
import { MockOcrProvider } from '../../services/parse-service/dist/ocr.js';
import { ParseProcessor } from '../../services/parse-service/dist/processor.js';
import { AiExtractProcessor } from '../../services/ai-extract-service/dist/processor.js';
import { InMemoryTokenBucketRateLimiter as AiRateLimiter } from '../../services/ai-extract-service/dist/rate-limiter.js';
import { createDeliveryApp } from '../../services/delivery-service/dist/app.js';
import { UndiciEvaloraClient } from '../../services/delivery-service/dist/evalora-client.js';
import { createMockEvaloraApp } from '../../services/delivery-service/dist/mock-evalora.js';
import { DeliveryProcessor } from '../../services/delivery-service/dist/processor.js';
import { InMemoryTokenBucketRateLimiter as DeliveryRateLimiter } from '../../services/delivery-service/dist/rate-limiter.js';
import { createStatusApp } from '../../services/status-service/dist/app.js';
import { InMemoryBatchEventBroadcaster } from '../../services/status-service/dist/broadcaster.js';
import { createGatewayApp } from '../../services/gateway/dist/app.js';
import { InMemoryClientAuthStore } from '../../services/gateway/dist/auth.js';
import { UndiciUpstreamClient } from '../../services/gateway/dist/upstream.js';

const LOCAL_CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const LOCAL_API_KEY = 'dev-local-api-key';

class LocalObjectStore {
  constructor(bucketName = 'raw-resumes') {
    this.bucketName = bucketName;
    this.objects = new Map();
  }

  async downloadBuffer(fileKey) {
    const buf = this.objects.get(fileKey);
    if (!buf) throw new Error(`Local GCS object not found: ${fileKey}`);
    return buf;
  }

  async uploadText(fileKey, text) {
    this.objects.set(fileKey, Buffer.from(text, 'utf8'));
    return `gs://${this.bucketName}/${fileKey}`;
  }

  async exists(fileKey) {
    return this.objects.has(fileKey);
  }

  async readText(rawTextRef) {
    const prefix = `gs://${this.bucketName}/`;
    const key = rawTextRef.startsWith(prefix) ? rawTextRef.slice(prefix.length) : rawTextRef;
    const buf = this.objects.get(key);
    if (!buf) throw new Error(`Local GCS text not found: ${rawTextRef}`);
    return buf.toString('utf8');
  }
}

class LocalMemoryStore {
  constructor() {
    this.clients = new Map([
      [
        LOCAL_CLIENT_ID,
        {
          id: LOCAL_CLIENT_ID,
          name: 'Local Dev Client',
          evaloraApiKey: 'local-evalora-dev-key',
          defaults: {
            sector: 'Technology',
            roleTitle: 'Software Engineer',
            templateId: 'default-swe',
            delivery: 'email',
            language: 'en',
            durationMinutes: 30,
          },
        },
      ],
    ]);
    this.batches = new Map();
    this.resumes = new Map();
    this.parsedResumes = new Map();
    this.rawTextRefs = new Map();
    this.deliveries = new Map();
    this.events = [];
    this.eventIds = new Set();
  }

  recomputeBatch(batchId, statusHint) {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    const counts = {};
    let total = 0;
    let delivered = 0;
    let failed = 0;
    let review = 0;

    for (const r of this.resumes.values()) {
      if (r.batchId === batchId) {
        total += 1;
        counts[r.status] = (counts[r.status] ?? 0) + 1;
        if (r.status === 'DELIVERED') delivered += 1;
        else if (r.status === 'NEEDS_REVIEW') review += 1;
        else if (r.status.startsWith('FAILED_')) failed += 1;
      }
    }

    batch.totalFiles = total;
    batch.counts = counts;
    batch.updatedAt = new Date().toISOString();

    if (total > 0 && delivered === total) {
      batch.status = 'COMPLETED';
    } else if (total > 0 && delivered + failed + review === total && failed > 0) {
      batch.status = 'COMPLETED_WITH_ERRORS';
    } else if (statusHint && (batch.status === 'CREATED' || batch.status === 'UPLOADING')) {
      batch.status = statusHint;
    }
  }

  // IngestRepository
  async createBatch(clientId, input) {
    const now = new Date().toISOString();
    const batch = {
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
      createdAt: now,
      updatedAt: now,
    };
    this.batches.set(batch.id, batch);
    return batch;
  }

  async getBatch(clientId, batchId) {
    const b = this.batches.get(batchId);
    return b && b.clientId === clientId ? b : null;
  }

  async findExistingContentHashes(clientId, hashes) {
    const wanted = new Set(hashes);
    const found = new Set();
    for (const r of this.resumes.values()) {
      if (
        r.clientId === clientId &&
        r.contentHash &&
        wanted.has(r.contentHash) &&
        (r.status === 'PARSED' || r.status === 'DELIVERED')
      ) {
        found.add(r.contentHash);
      }
    }
    return found;
  }

  async insertResumesBatch(batchId, rows) {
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
    this.recomputeBatch(batchId, 'UPLOADING');
  }

  async markResumesUploadedByIds(batchId, clientId, items) {
    const updated = [];
    const now = new Date().toISOString();
    for (const item of items) {
      const r = this.resumes.get(item.resumeId);
      if (
        r &&
        r.batchId === batchId &&
        r.clientId === clientId &&
        (r.status === 'PENDING_UPLOAD' || r.status === 'FAILED_UPLOAD')
      ) {
        r.status = 'UPLOADED';
        if (item.contentHash) r.contentHash = item.contentHash;
        if (item.sizeBytes) r.sizeBytes = item.sizeBytes;
        r.updatedAt = now;
        updated.push(r);
      }
    }
    if (updated.length > 0) this.recomputeBatch(batchId, 'PROCESSING');
    return updated;
  }

  async markResumeUploadedByFileKey(fileKey, metadata) {
    const now = new Date().toISOString();
    for (const r of this.resumes.values()) {
      if (
        r.fileKey === fileKey &&
        (r.status === 'PENDING_UPLOAD' || r.status === 'FAILED_UPLOAD')
      ) {
        r.status = 'UPLOADED';
        if (metadata?.sizeBytes) r.sizeBytes = metadata.sizeBytes;
        r.updatedAt = now;
        this.recomputeBatch(r.batchId, 'PROCESSING');
        return r;
      }
    }
    return null;
  }

  async appendAuditEvents(events) {
    for (const ev of events) {
      if (!this.eventIds.has(ev.eventId)) {
        this.eventIds.add(ev.eventId);
        this.events.push(ev);
        if (ev.eventType === 'resume.text_extracted') {
          this.rawTextRefs.set(ev.payload.resumeId, {
            rawTextRef: ev.payload.rawTextRef,
            charCount: ev.payload.charCount,
          });
        }
      }
    }
  }

  // ParseRepository + AiExtractRepository
  async getResumeState(resumeId) {
    return this.resumes.get(resumeId) ?? null;
  }

  async findReusableByContentHash(clientId, contentHash, excludeResumeId) {
    for (const r of this.resumes.values()) {
      if (r.clientId === clientId && r.contentHash === contentHash && r.id !== excludeResumeId) {
        if (r.status === 'PARSED' || r.status === 'DELIVERED') {
          const parsed = this.parsedResumes.get(r.id);
          if (parsed) {
            return {
              kind: 'parsed',
              rawTextRef: parsed.rawTextRef,
              parsedData: parsed.parsedData,
              model: parsed.model,
              confidence: parsed.confidence,
              schemaVersion: parsed.schemaVersion,
            };
          }
        }
        if (r.status === 'TEXT_EXTRACTED') {
          const ref = this.rawTextRefs.get(r.id);
          if (ref) return { kind: 'text', ...ref };
        }
      }
    }
    return null;
  }

  async markTextExtracted(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r || !['PENDING_UPLOAD', 'UPLOADED', 'FAILED_PARSE'].includes(r.status)) return false;
    r.status = 'TEXT_EXTRACTED';
    r.contentHash = input.contentHash;
    r.errorCode = null;
    r.attempts += 1;
    r.updatedAt = new Date().toISOString();
    this.recomputeBatch(input.batchId, 'PROCESSING');
    return true;
  }

  async saveDedupedParsedResume(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r || !['PENDING_UPLOAD', 'UPLOADED', 'FAILED_PARSE'].includes(r.status)) return false;
    r.status = input.status;
    r.contentHash = input.contentHash;
    r.errorCode = null;
    r.attempts += 1;
    r.updatedAt = new Date().toISOString();
    this.parsedResumes.set(input.resumeId, {
      ...input,
      tokensIn: 0,
      tokensOut: 0,
    });
    this.recomputeBatch(input.batchId, 'PROCESSING');
    return true;
  }

  async markParseFailed(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r) return;
    r.status = 'FAILED_PARSE';
    if (input.contentHash) r.contentHash = input.contentHash;
    r.errorCode = input.errorCode;
    r.attempts += 1;
    r.updatedAt = new Date().toISOString();
    this.recomputeBatch(input.batchId);
  }

  async saveParsedResult(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r || !['TEXT_EXTRACTED', 'UPLOADED', 'FAILED_EXTRACT'].includes(r.status)) return false;
    r.status = input.status;
    r.errorCode = input.errorCode ?? null;
    r.attempts += 1;
    r.updatedAt = new Date().toISOString();
    this.parsedResumes.set(input.resumeId, input);
    this.recomputeBatch(input.batchId, 'PROCESSING');
    return true;
  }

  async markExtractFailed(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r) return;
    r.status = 'FAILED_EXTRACT';
    r.errorCode = input.errorCode;
    r.attempts += 1;
    r.updatedAt = new Date().toISOString();
    this.recomputeBatch(input.batchId);
  }

  // DeliveryRepository
  async getDeliveryContext(resumeId) {
    const r = this.resumes.get(resumeId);
    if (!r) return null;
    const batch = this.batches.get(r.batchId);
    const client = this.clients.get(r.clientId);
    const parsed = this.parsedResumes.get(resumeId);
    const existingDelivery = this.deliveries.get(resumeId);
    if (!batch || !client) return null;

    return {
      resumeId: r.id,
      batchId: r.batchId,
      clientId: r.clientId,
      status: r.status,
      evaloraApiKeyRef: client.evaloraApiKey,
      batchConfig: {
        sector: batch.sector,
        roleTitle: batch.roleTitle,
        templateId: batch.templateId,
        delivery: batch.delivery,
        settings: batch.settings,
      },
      parsedData: parsed?.parsedData ?? null,
      alreadyDelivered: r.status === 'DELIVERED' || Boolean(existingDelivery?.deliveredAt),
    };
  }

  async recordDeliverySuccess(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r || !['PARSED', 'NEEDS_REVIEW', 'FAILED_DELIVERY'].includes(r.status)) return false;
    r.status = 'DELIVERED';
    r.errorCode = null;
    r.attempts += input.attempts;
    r.updatedAt = new Date().toISOString();
    this.deliveries.set(input.externalRef, input);
    this.recomputeBatch(input.batchId);
    return true;
  }

  async recordDeliveryFailure(input) {
    const r = this.resumes.get(input.resumeId);
    if (!r || r.status === 'DELIVERED') return;
    r.status = input.targetStatus;
    r.errorCode = input.errorCode;
    r.attempts += input.attempts;
    r.updatedAt = new Date().toISOString();
    this.deliveries.set(input.externalRef, input);
    this.recomputeBatch(input.batchId);
  }

  // StatusRepository
  async recordEvent(event) {
    await this.appendAuditEvents([event]);
    const b = this.batches.get(event.payload.batchId);
    return b ? { counts: b.counts, totalFiles: b.totalFiles } : {};
  }

  async listBatches(clientId, options) {
    const items = Array.from(this.batches.values())
      .filter((b) => b.clientId === clientId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((b) => this.enrichBatchSummary(b));
    return {
      total: items.length,
      items: items.slice(options.offset, options.offset + options.limit),
    };
  }

  enrichBatchSummary(b) {
    let tokensIn = 0;
    let tokensOut = 0;
    for (const r of this.resumes.values()) {
      if (r.batchId === b.id) {
        const parsed = this.parsedResumes.get(r.id);
        if (parsed) {
          tokensIn += parsed.tokensIn ?? 0;
          tokensOut += parsed.tokensOut ?? 0;
        }
      }
    }
    return { ...b, tokensIn, tokensOut };
  }

  async getBatchSummary(clientId, batchId) {
    const b = this.batches.get(batchId);
    if (!b || b.clientId !== clientId) return null;
    return this.enrichBatchSummary(b);
  }

  toResumeListItem(r) {
    const parsed = this.parsedResumes.get(r.id);
    return {
      id: r.id,
      batchId: r.batchId,
      fileName: r.fileName,
      mimeType: r.mimeType,
      sizeBytes: r.sizeBytes,
      status: r.status,
      errorCode: r.errorCode,
      attempts: r.attempts,
      candidateName: parsed?.parsedData?.candidate?.name ?? null,
      candidateEmail: parsed?.parsedData?.candidate?.email ?? null,
      confidence: parsed?.confidence ?? null,
      model: parsed?.model ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async listBatchResumes(clientId, batchId, options) {
    const q = options.q?.trim().toLowerCase();
    const filtered = Array.from(this.resumes.values())
      .filter((r) => {
        if (r.clientId !== clientId || r.batchId !== batchId) return false;
        if (options.status && r.status !== options.status) return false;
        const item = this.toResumeListItem(r);
        if (q) {
          const hay = `${item.fileName} ${item.candidateName ?? ''} ${item.candidateEmail ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((r) => this.toResumeListItem(r));

    return {
      total: filtered.length,
      items: filtered.slice(options.offset, options.offset + options.limit),
    };
  }

  async getResumeDetail(clientId, resumeId) {
    const r = this.resumes.get(resumeId);
    if (!r || r.clientId !== clientId) return null;
    const parsed = this.parsedResumes.get(resumeId);
    const delivery = this.deliveries.get(resumeId);
    const evs = this.events
      .filter((e) => e.payload.resumeId === resumeId)
      .map((e) => ({
        eventId: e.eventId,
        eventType: e.eventType,
        occurredAt: e.occurredAt,
        payload: e.payload,
      }));

    return {
      ...this.toResumeListItem(r),
      fileKey: r.fileKey,
      contentHash: r.contentHash,
      rawTextRef: parsed?.rawTextRef ?? this.rawTextRefs.get(resumeId)?.rawTextRef ?? null,
      parsedData: parsed?.parsedData ?? null,
      delivery: delivery
        ? {
            externalRef: delivery.externalRef,
            responseStatus: delivery.responseStatus ?? null,
            responseBody: delivery.responseBody ?? null,
            attempts: delivery.attempts ?? 0,
            deliveredAt: delivery.deliveredAt ?? null,
          }
        : null,
      events: evs,
    };
  }

  async updateParsedResume(clientId, resumeId, parsedData) {
    const r = this.resumes.get(resumeId);
    if (!r || r.clientId !== clientId || r.status === 'DELIVERED') return null;
    const hasEmail = Boolean(parsedData.candidate.email?.trim());
    r.status = hasEmail ? 'PARSED' : 'NEEDS_REVIEW';
    r.errorCode = hasEmail ? null : 'MISSING_EMAIL';
    r.updatedAt = new Date().toISOString();

    const prev = this.parsedResumes.get(resumeId);
    this.parsedResumes.set(resumeId, {
      resumeId,
      rawTextRef: prev?.rawTextRef ?? 'manual-edit',
      parsedData,
      model: prev?.model ?? 'manual-edit',
      tokensIn: prev?.tokensIn ?? 0,
      tokensOut: prev?.tokensOut ?? 0,
      confidence: 1.0,
      schemaVersion: '1.0.0',
    });
    this.recomputeBatch(r.batchId);
    return { status: r.status, batchId: r.batchId };
  }

  async listFailures(clientId, options) {
    const filtered = Array.from(this.resumes.values())
      .filter((r) => {
        if (r.clientId !== clientId) return false;
        if (options.batchId && r.batchId !== options.batchId) return false;
        return r.status.startsWith('FAILED_') || r.status === 'NEEDS_REVIEW';
      })
      .map((r) => this.toResumeListItem(r));
    return {
      total: filtered.length,
      items: filtered.slice(options.offset, options.offset + options.limit),
    };
  }

  async getResumesForRetry(clientId, resumeIds) {
    const wanted = new Set(resumeIds);
    return Array.from(this.resumes.values())
      .filter((r) => r.clientId === clientId && wanted.has(r.id))
      .map((r) => ({
        ...r,
        rawTextRef: this.parsedResumes.get(r.id)?.rawTextRef ?? this.rawTextRefs.get(r.id)?.rawTextRef ?? null,
      }));
  }

  async getClientSettings(clientId) {
    const c = this.clients.get(clientId);
    if (!c) return null;
    const masked =
      c.evaloraApiKey && c.evaloraApiKey.length > 4
        ? `${'*'.repeat(12)}${c.evaloraApiKey.slice(-4)}`
        : c.evaloraApiKey
          ? '****'
          : null;
    return {
      clientId: c.id,
      name: c.name,
      hasEvaloraApiKey: Boolean(c.evaloraApiKey),
      evaloraApiKeyMasked: masked,
      defaults: c.defaults,
    };
  }

  async updateClientSettings(clientId, input) {
    const c = this.clients.get(clientId);
    if (!c) return null;
    if (input.evaloraApiKey?.trim()) c.evaloraApiKey = input.evaloraApiKey.trim();
    if (input.defaults) c.defaults = { ...c.defaults, ...input.defaults };
    return this.getClientSettings(clientId);
  }

  async ping() {
    return true;
  }
}

function startFakeGcsServer(objectStore, port, logger) {
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', `http://localhost:${port}`);
    if (
      (req.method === 'PUT' || req.method === 'POST') &&
      parsedUrl.pathname.startsWith('/upload/storage/v1/b/')
    ) {
      const objectName = parsedUrl.searchParams.get('name');
      if (!objectName) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing ?name=' }));
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const buffer = Buffer.concat(chunks);
        objectStore.objects.set(objectName, buffer);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: objectName, size: buffer.length }));
      });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname.startsWith('/storage/v1/b/')) {
      const parts = parsedUrl.pathname.split('/o/');
      const key = parts[1] ? decodeURIComponent(parts[1]) : '';
      const buf = objectStore.objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(buf);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(port, () => {
      logger.info({ port }, 'local fake-gcs server listening');
      resolve(server);
    });
  });
}

async function main() {
  loadDotenvIfPresent();

  const env = {
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
    LLM_MOCK_MODE: (process.env.LLM_MOCK_MODE ?? 'true').trim().toLowerCase() === 'true',
    OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    LLM_PRIMARY_MODEL: process.env.LLM_PRIMARY_MODEL ?? 'google/gemini-2.0-flash-001',
    LLM_FALLBACK_MODEL: process.env.LLM_FALLBACK_MODEL ?? 'openai/gpt-4o-mini',
    RATE_LIMIT_MAX: Number(process.env.RATE_LIMIT_MAX ?? 10000),
  };

  const logger = createLogger({
    service: 'local-stack',
    level: env.LOG_LEVEL,
  });

  const store = new LocalMemoryStore();
  const objectStore = new LocalObjectStore('raw-resumes');
  const queue = new InMemoryQueueClient({ asyncDelivery: true });
  const broadcaster = new InMemoryBatchEventBroadcaster();

  // 1. Mock Evalora Server (:4099)
  const mockEvaloraApp = createMockEvaloraApp({ logger });
  const mockEvaloraServer = mockEvaloraApp.listen(4099, () => {
    logger.info({ port: 4099 }, 'mock-evalora listening');
  });

  // 2. Local GCS HTTP Server (:4443)
  const gcsServer = await startFakeGcsServer(objectStore, 4443, logger);

  // 3. Parse Worker
  const textExtractor = new WorkerPoolTextExtractor({ maxThreads: 2 });
  const parseProcessor = new ParseProcessor({
    logger: logger.child({ component: 'parse-service' }),
    repository: store,
    storage: objectStore,
    extractor: textExtractor,
    ocrProvider: new MockOcrProvider(),
    queue,
  });

  // 4. AI Extract Worker (real OpenRouter when LLM_MOCK_MODE=false & API key set)
  let openRouterClient;
  const llmProvider =
    !env.LLM_MOCK_MODE && env.OPENROUTER_API_KEY
      ? ((openRouterClient = new OpenRouterClient({
          apiKey: env.OPENROUTER_API_KEY,
          baseUrl: env.OPENROUTER_BASE_URL,
        })),
        logger.info(
          { primary: env.LLM_PRIMARY_MODEL, fallback: env.LLM_FALLBACK_MODEL },
          'using LIVE OpenRouter LLM',
        ),
        openRouterClient)
      : (logger.info('using MockLlmProvider'), new MockLlmProvider());

  const llmExtractor = new ResumeLlmExtractor({
    provider: llmProvider,
    primaryModel: env.LLM_PRIMARY_MODEL,
    fallbackModels: [env.LLM_FALLBACK_MODEL],
    logger: logger.child({ component: 'llm' }),
  });

  const aiProcessor = new AiExtractProcessor({
    logger: logger.child({ component: 'ai-extract-service' }),
    repository: store,
    textReader: objectStore,
    extractor: llmExtractor,
    rateLimiter: new AiRateLimiter({ capacity: 25, refillPerSecond: 10 }),
    queue,
  });

  // 5. Delivery Worker & HTTP (:4004)
  const evaloraClient = new UndiciEvaloraClient({
    baseUrl: 'http://127.0.0.1:4099',
    defaultApiKey: 'local-evalora-dev-key',
  });
  const deliveryProcessor = new DeliveryProcessor({
    logger: logger.child({ component: 'delivery-service' }),
    repository: store,
    evaloraClient,
    rateLimiter: new DeliveryRateLimiter({ capacity: 40, refillPerSecond: 20 }),
    queue,
  });
  const deliveryApp = createDeliveryApp({
    logger: logger.child({ component: 'delivery-service' }),
    repository: store,
    processor: deliveryProcessor,
    queue,
  });
  const deliveryServer = deliveryApp.listen(4004, () => {
    logger.info({ port: 4004 }, 'delivery-service listening');
  });

  // Wire queue subscriptions (fire-and-forget async pipeline)
  await queue.subscribe(
    { subscriptionName: 'local-parse', topicName: TOPICS.RESUME_UPLOADED },
    async (ev) => parseProcessor.handleResumeUploaded(ev),
  );
  await queue.subscribe(
    { subscriptionName: 'local-ai', topicName: TOPICS.RESUME_TEXT_EXTRACTED },
    async (ev) => aiProcessor.handleTextExtracted(ev),
  );
  await queue.subscribe(
    { subscriptionName: 'local-delivery', topicName: TOPICS.RESUME_PARSED },
    async (ev) => deliveryProcessor.handleResumeParsed(ev),
  );

  for (const topic of [
    TOPICS.RESUME_UPLOADED,
    TOPICS.RESUME_TEXT_EXTRACTED,
    TOPICS.RESUME_PARSED,
    TOPICS.RESUME_DELIVERED,
    TOPICS.RESUME_FAILED,
  ]) {
    await queue.subscribe({ subscriptionName: `local-status-${topic}`, topicName: topic }, async (ev) => {
      const snap = await store.recordEvent(ev);
      await broadcaster.publish({
        batchId: ev.payload.batchId,
        eventType: ev.eventType,
        resumeId: ev.payload.resumeId,
        occurredAt: ev.occurredAt,
        counts: snap.counts,
        totalFiles: snap.totalFiles,
      });
    });
  }

  // 6. Ingest Service (:4001)
  const ingestApp = createIngestApp({
    logger: logger.child({ component: 'ingest-service' }),
    repository: store,
    storage: new GcsStorageUrlProvider({
      bucketName: 'raw-resumes',
      projectId: 'resume-platform-local',
      emulatorHost: 'http://localhost:4443',
    }),
    queue,
  });
  const ingestServer = ingestApp.listen(4001, () => {
    logger.info({ port: 4001 }, 'ingest-service listening');
  });

  // 7. Status Service (:4005)
  const statusApp = createStatusApp({
    logger: logger.child({ component: 'status-service' }),
    repository: store,
    broadcaster,
    queue,
    triggerDeliveryRetry: async (resumeId, correlationId) => {
      await deliveryProcessor.deliverResume(resumeId, { correlationId });
    },
  });
  const statusServer = statusApp.listen(4005, () => {
    logger.info({ port: 4005 }, 'status-service listening');
  });

  // 8. API Gateway (:4000)
  const ingestUpstream = new UndiciUpstreamClient('http://127.0.0.1:4001');
  const statusUpstream = new UndiciUpstreamClient('http://127.0.0.1:4005');
  const gatewayApp = createGatewayApp({
    logger: logger.child({ component: 'gateway' }),
    authStore: new InMemoryClientAuthStore([
      { apiKey: LOCAL_API_KEY, client: { id: LOCAL_CLIENT_ID, name: 'Local Dev Client' } },
    ]),
    ingestClient: ingestUpstream,
    statusClient: statusUpstream,
    rateLimitMax: env.RATE_LIMIT_MAX,
  });
  const gatewayServer = gatewayApp.listen(4000, () => {
    logger.info({ port: 4000 }, 'gateway listening (API key: dev-local-api-key)');
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await Promise.all([
        new Promise((r) => gatewayServer.close(() => r())),
        new Promise((r) => ingestServer.close(() => r())),
        new Promise((r) => deliveryServer.close(() => r())),
        new Promise((r) => statusServer.close(() => r())),
        new Promise((r) => mockEvaloraServer.close(() => r())),
        new Promise((r) => gcsServer.close(() => r())),
      ]);
      await ingestUpstream.close();
      await statusUpstream.close();
      await evaloraClient.close();
      await openRouterClient?.close();
      await textExtractor.destroy();
      await queue.close();
      await broadcaster.close();
    },
  });
}

main().catch((err) => {
  console.error('Fatal error in local runner:', err);
  process.exit(1);
});
