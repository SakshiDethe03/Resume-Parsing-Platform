import { randomUUID } from 'node:crypto';
import type { Logger } from '@resume-platform/config';
import {
  ParsedResumePayloadSchema,
  ResumeStatusSchema,
  TOPICS,
  buildEventEnvelope,
} from '@resume-platform/contracts';
import type { QueueClient } from '@resume-platform/queue';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import type { BatchEventBroadcaster } from './broadcaster.js';
import type { StatusRepository } from './repository.js';

export interface StatusAppDependencies {
  logger: Logger;
  repository: StatusRepository;
  broadcaster: BatchEventBroadcaster;
  queue: QueueClient;
  triggerDeliveryRetry: (resumeId: string, correlationId: string) => Promise<void>;
}

const RetryRequestSchema = z.object({
  resumeIds: z.array(z.string().uuid()).min(1).max(200),
});

const UpdateSettingsSchema = z.object({
  evaloraApiKey: z.string().trim().min(1).max(500).optional(),
  defaults: z
    .object({
      sector: z.string().trim().min(1).max(120).optional(),
      roleTitle: z.string().trim().min(1).max(200).optional(),
      templateId: z.string().trim().min(1).max(120).optional(),
      delivery: z.string().trim().min(1).max(80).optional(),
      language: z.string().trim().min(2).max(20).optional(),
      durationMinutes: z.number().int().min(5).max(180).optional(),
    })
    .optional(),
});

function getClientId(req: Request): string | null {
  const header = req.header('x-client-id');
  const parsed = z.string().uuid().safeParse(header);
  return parsed.success ? parsed.data : null;
}

export function createStatusApp(deps: StatusAppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'status-service' });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    const [dbOk, queueOk] = await Promise.all([deps.repository.ping(), deps.queue.ping()]);
    const ok = dbOk && queueOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { database: dbOk, queue: queueOk },
    });
  });

  app.get('/v1/batches', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }

    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) || 25));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const result = await deps.repository.listBatches(clientId, { limit, offset });
    res.status(200).json(result);
  });

  app.get('/v1/batches/:batchId/summary', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const batchId = z.string().uuid().safeParse(req.params.batchId);
    if (!batchId.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const summary = await deps.repository.getBatchSummary(clientId, batchId.data);
    if (!summary) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    res.status(200).json(summary);
  });

  app.get('/v1/batches/:batchId/events', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const batchId = z.string().uuid().safeParse(req.params.batchId);
    if (!batchId.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const summary = await deps.repository.getBatchSummary(clientId, batchId.data);
    if (!summary) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (eventName: string, data: unknown) => {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('snapshot', summary);

    const unsubscribe = deps.broadcaster.subscribe(batchId.data, (msg) => {
      writeEvent('progress', msg);
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
  });

  app.get('/v1/batches/:batchId/resumes', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const batchId = z.string().uuid().safeParse(req.params.batchId);
    if (!batchId.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    let statusFilter: z.infer<typeof ResumeStatusSchema> | undefined;
    if (rawStatus) {
      const parsedStatus = ResumeStatusSchema.safeParse(rawStatus);
      if (!parsedStatus.success) {
        res.status(400).json({ error: 'Invalid status filter' });
        return;
      }
      statusFilter = parsedStatus.data;
    }

    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100) || 100));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);

    const result = await deps.repository.listBatchResumes(clientId, batchId.data, {
      status: statusFilter,
      q,
      limit,
      offset,
    });
    res.status(200).json(result);
  });

  app.get('/v1/resumes/:resumeId', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const resumeId = z.string().uuid().safeParse(req.params.resumeId);
    if (!resumeId.success) {
      res.status(400).json({ error: 'Invalid resumeId' });
      return;
    }

    const detail = await deps.repository.getResumeDetail(clientId, resumeId.data);
    if (!detail) {
      res.status(404).json({ error: 'Resume not found' });
      return;
    }
    res.status(200).json(detail);
  });

  app.patch('/v1/resumes/:resumeId', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const resumeId = z.string().uuid().safeParse(req.params.resumeId);
    if (!resumeId.success) {
      res.status(400).json({ error: 'Invalid resumeId' });
      return;
    }

    const bodySchema = z.object({
      parsedData: ParsedResumePayloadSchema,
      deliverNow: z.boolean().default(true),
    });
    const parsedBody = bodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'Invalid parsedData payload', details: parsedBody.error.flatten() });
      return;
    }

    const updated = await deps.repository.updateParsedResume(
      clientId,
      resumeId.data,
      parsedBody.data.parsedData,
    );
    if (!updated) {
      res.status(404).json({ error: 'Resume not found or already delivered' });
      return;
    }

    let deliveryTriggered = false;
    if (parsedBody.data.deliverNow && updated.status === 'PARSED') {
      const correlationId = req.header('x-correlation-id') ?? randomUUID();
      await deps.triggerDeliveryRetry(resumeId.data, correlationId);
      deliveryTriggered = true;
    }

    res.status(200).json({
      resumeId: resumeId.data,
      status: updated.status,
      deliveryTriggered,
    });
  });

  app.get('/v1/failures', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const batchId =
      typeof req.query.batchId === 'string' && req.query.batchId.length > 0
        ? z.string().uuid().safeParse(req.query.batchId)
        : null;
    if (batchId && !batchId.success) {
      res.status(400).json({ error: 'Invalid batchId' });
      return;
    }

    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const result = await deps.repository.listFailures(clientId, {
      batchId: batchId?.success ? batchId.data : undefined,
      limit,
      offset,
    });
    res.status(200).json(result);
  });

  app.post('/v1/failures/retry', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const body = RetryRequestSchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid retry request', details: body.error.flatten() });
      return;
    }

    const targets = await deps.repository.getResumesForRetry(clientId, body.data.resumeIds);
    const correlationId = req.header('x-correlation-id') ?? randomUUID();
    const results: Array<{ resumeId: string; action: string }> = [];

    for (const target of targets) {
      if (target.status === 'FAILED_PARSE' || target.status === 'FAILED_UPLOAD') {
        await deps.queue.publish(
          TOPICS.RESUME_UPLOADED,
          buildEventEnvelope(
            TOPICS.RESUME_UPLOADED,
            {
              resumeId: target.id,
              batchId: target.batchId,
              clientId: target.clientId,
              fileKey: target.fileKey,
              fileName: target.fileName,
              mimeType: target.mimeType,
              sizeBytes: target.sizeBytes,
              ...(target.contentHash ? { contentHash: target.contentHash } : {}),
            },
            { correlationId },
          ),
        );
        results.push({ resumeId: target.id, action: 'requeued_parse' });
      } else if (target.status === 'FAILED_EXTRACT' && target.rawTextRef && target.contentHash) {
        await deps.queue.publish(
          TOPICS.RESUME_TEXT_EXTRACTED,
          buildEventEnvelope(
            TOPICS.RESUME_TEXT_EXTRACTED,
            {
              resumeId: target.id,
              batchId: target.batchId,
              clientId: target.clientId,
              contentHash: target.contentHash,
              rawTextRef: target.rawTextRef,
              charCount: 0,
              extractionMethod: 'dedupe' as const,
              deduped: true,
            },
            { correlationId },
          ),
        );
        results.push({ resumeId: target.id, action: 'requeued_extract' });
      } else if (target.status === 'FAILED_DELIVERY' || target.status === 'PARSED') {
        await deps.triggerDeliveryRetry(target.id, correlationId);
        results.push({ resumeId: target.id, action: 'retried_delivery' });
      } else {
        results.push({ resumeId: target.id, action: `skipped_${target.status}` });
      }
    }

    res.status(200).json({ count: results.length, results });
  });

  app.get('/v1/settings', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }

    const settings = await deps.repository.getClientSettings(clientId);
    if (!settings) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }
    res.status(200).json(settings);
  });

  app.put('/v1/settings', async (req: Request, res: Response) => {
    const clientId = getClientId(req);
    if (!clientId) {
      res.status(401).json({ error: 'Missing or invalid x-client-id header' });
      return;
    }
    const body = UpdateSettingsSchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid settings payload', details: body.error.flatten() });
      return;
    }

    const updated = await deps.repository.updateClientSettings(clientId, body.data);
    if (!updated) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }
    res.status(200).json(updated);
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error({ err, path: req.path }, 'status-service request error');
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
