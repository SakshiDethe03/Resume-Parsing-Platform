import { randomUUID } from 'node:crypto';
import type { Logger } from '@resume-platform/config';
import {
  CreateBatchRequestSchema,
  MAX_UPLOAD_URLS_PER_REQUEST,
  RequestUploadUrlsRequestSchema,
  TOPICS,
  buildEventEnvelope,
  type SignedUploadUrlItem,
} from '@resume-platform/contracts';
import type { QueueClient } from '@resume-platform/queue';
import compression from 'compression';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import type { IngestRepository, ResumeRecord } from './repository.js';
import type { StorageUrlProvider } from './storage.js';

export interface IngestAppDependencies {
  logger: Logger;
  repository: IngestRepository;
  storage: StorageUrlProvider;
  queue: QueueClient;
  signedUrlTtlSeconds?: number;
}

const CompleteUploadsRequestSchema = z.object({
  items: z
    .array(
      z.object({
        resumeId: z.string().uuid(),
        contentHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
        sizeBytes: z.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(MAX_UPLOAD_URLS_PER_REQUEST),
});

const GcsPubSubPushSchema = z.object({
  message: z.object({
    data: z.string().min(1),
    attributes: z
      .object({
        eventType: z.string().optional(),
        bucketId: z.string().optional(),
        objectId: z.string().optional(),
      })
      .passthrough()
      .optional(),
  }),
});

const GcsObjectPayloadSchema = z.object({
  bucket: z.string().min(1),
  name: z.string().min(1),
  size: z.union([z.string(), z.number()]).optional(),
});

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function getClientId(req: Request): string | null {
  const header = req.header('x-client-id');
  const parsed = z.string().uuid().safeParse(header);
  return parsed.success ? parsed.data : null;
}

export function createIngestApp(deps: IngestAppDependencies): Express {
  const app = express();
  const signedUrlTtlSeconds = deps.signedUrlTtlSeconds ?? 15 * 60;

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(compression());
  app.use(express.json({ limit: '2mb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const correlationId = req.header('x-correlation-id') ?? randomUUID();
    res.setHeader('x-correlation-id', correlationId);
    req.headers['x-correlation-id'] = correlationId;
    next();
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'ingest-service' });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    const [dbOk, queueOk] = await Promise.all([deps.repository.ping(), deps.queue.ping()]);
    const ok = dbOk && queueOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { database: dbOk, queue: queueOk },
    });
  });

  app.post('/v1/batches', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }

    const parsed = CreateBatchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid batch payload', details: parsed.error.flatten() });
      return;
    }

    const batch = await deps.repository.createBatch(clientId, parsed.data);
    deps.logger.info(
      { clientId, batchId: batch.id, correlationId: req.header('x-correlation-id') },
      'batch created',
    );
    res.status(201).json(batch);
  });

  app.get('/v1/batches/:batchId', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const batchIdParsed = z.string().uuid().safeParse(req.params.batchId);
    if (!batchIdParsed.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const batch = await deps.repository.getBatch(clientId, batchIdParsed.data);
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    res.status(200).json(batch);
  });

  app.post('/v1/batches/:batchId/uploads', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }

    const batchIdParsed = z.string().uuid().safeParse(req.params.batchId);
    if (!batchIdParsed.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }
    const batchId = batchIdParsed.data;

    const batch = await deps.repository.getBatch(clientId, batchId);
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    const bodyParsed = RequestUploadUrlsRequestSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({ error: 'Invalid upload request', details: bodyParsed.error.flatten() });
      return;
    }

    const files = bodyParsed.data.files;
    const candidateHashes = files
      .map((f) => f.contentHash?.toLowerCase())
      .filter((h): h is string => Boolean(h));
    const existingHashes = await deps.repository.findExistingContentHashes(
      clientId,
      candidateHashes,
    );

    const rowsToInsert = files.map((file) => {
      const resumeId = randomUUID();
      const safeName = sanitizeFileName(file.fileName);
      const fileKey = `clients/${clientId}/batches/${batchId}/${resumeId}-${safeName}`;
      return {
        id: resumeId,
        batchId,
        clientId,
        clientFileId: file.clientFileId,
        fileKey,
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        contentHash: file.contentHash ? file.contentHash.toLowerCase() : null,
      };
    });

    await deps.repository.insertResumesBatch(batchId, rowsToInsert);

    const signedItems: SignedUploadUrlItem[] = await Promise.all(
      rowsToInsert.map(async (row) => {
        const signed = await deps.storage.getSignedPutUrl({
          fileKey: row.fileKey,
          mimeType: row.mimeType,
          expiresInSeconds: signedUrlTtlSeconds,
        });
        return {
          clientFileId: row.clientFileId,
          resumeId: row.id,
          fileKey: row.fileKey,
          uploadUrl: signed.uploadUrl,
          expiresAt: signed.expiresAt,
          deduped: row.contentHash ? existingHashes.has(row.contentHash) : false,
        };
      }),
    );

    deps.logger.info(
      {
        clientId,
        batchId,
        count: signedItems.length,
        correlationId: req.header('x-correlation-id'),
      },
      'issued signed upload urls',
    );

    res.status(201).json({
      batchId,
      items: signedItems,
    });
  });

  async function publishUploadedEvents(
    resumes: ResumeRecord[],
    correlationId: string,
  ): Promise<void> {
    if (resumes.length === 0) return;

    const events = resumes.map((resume) =>
      buildEventEnvelope(
        TOPICS.RESUME_UPLOADED,
        {
          resumeId: resume.id,
          batchId: resume.batchId,
          clientId: resume.clientId,
          fileKey: resume.fileKey,
          fileName: resume.fileName,
          mimeType: resume.mimeType,
          sizeBytes: resume.sizeBytes,
          ...(resume.contentHash ? { contentHash: resume.contentHash } : {}),
        },
        { correlationId },
      ),
    );

    await deps.repository.appendAuditEvents(events);
    await deps.queue.publishBatch(TOPICS.RESUME_UPLOADED, events);
  }

  app.post('/v1/batches/:batchId/uploads/complete', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }

    const batchIdParsed = z.string().uuid().safeParse(req.params.batchId);
    if (!batchIdParsed.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const bodyParsed = CompleteUploadsRequestSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({ error: 'Invalid completion payload', details: bodyParsed.error.flatten() });
      return;
    }

    const updated = await deps.repository.markResumesUploadedByIds(
      batchIdParsed.data,
      clientId,
      bodyParsed.data.items,
    );

    const correlationId = req.header('x-correlation-id') ?? randomUUID();
    await publishUploadedEvents(updated, correlationId);

    res.status(200).json({
      batchId: batchIdParsed.data,
      accepted: updated.length,
      resumeIds: updated.map((r) => r.id),
    });
  });

  app.post('/internal/gcs/notify', async (req: Request, res: Response) => {
    const pushParsed = GcsPubSubPushSchema.safeParse(req.body);
    if (!pushParsed.success) {
      res.status(400).json({ error: 'Invalid GCS Pub/Sub push payload' });
      return;
    }

    const eventType = pushParsed.data.message.attributes?.eventType;
    if (eventType && eventType !== 'OBJECT_FINALIZE') {
      res.status(200).json({ ignored: true, reason: `eventType=${eventType}` });
      return;
    }

    let decodedObj: unknown;
    try {
      const jsonStr = Buffer.from(pushParsed.data.message.data, 'base64').toString('utf8');
      decodedObj = JSON.parse(jsonStr);
    } catch {
      res.status(400).json({ error: 'Invalid base64 JSON in Pub/Sub message.data' });
      return;
    }

    const objParsed = GcsObjectPayloadSchema.safeParse(decodedObj);
    if (!objParsed.success) {
      res.status(400).json({ error: 'Invalid GCS object payload' });
      return;
    }

    const sizeNum =
      objParsed.data.size !== undefined ? Number(objParsed.data.size) : undefined;
    const updated = await deps.repository.markResumeUploadedByFileKey(objParsed.data.name, {
      ...(sizeNum && Number.isFinite(sizeNum) && sizeNum > 0 ? { sizeBytes: sizeNum } : {}),
    });

    if (!updated) {
      res.status(200).json({ processed: false, idempotent: true });
      return;
    }

    const correlationId = req.header('x-correlation-id') ?? randomUUID();
    await publishUploadedEvents([updated], correlationId);

    res.status(200).json({ processed: true, resumeId: updated.id });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error(
      { err, path: req.path, correlationId: req.header('x-correlation-id') },
      'unhandled ingest-service error',
    );
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
