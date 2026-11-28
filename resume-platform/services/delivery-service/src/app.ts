import type { Logger } from '@resume-platform/config';
import type { QueueClient } from '@resume-platform/queue';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import type { DeliveryProcessor } from './processor.js';
import type { DeliveryRepository } from './repository.js';

export interface DeliveryAppDependencies {
  logger: Logger;
  repository: DeliveryRepository;
  processor: DeliveryProcessor;
  queue: QueueClient;
}

export function createDeliveryApp(deps: DeliveryAppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'delivery-service' });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    const [dbOk, queueOk] = await Promise.all([deps.repository.ping(), deps.queue.ping()]);
    const ok = dbOk && queueOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { database: dbOk, queue: queueOk },
    });
  });

  app.post('/internal/deliveries/:resumeId/retry', async (req: Request, res: Response) => {
    const parsedId = z.string().uuid().safeParse(req.params.resumeId);
    if (!parsedId.success) {
      res.status(400).json({ error: 'Invalid resumeId' });
      return;
    }

    const outcome = await deps.processor.deliverResume(parsedId.data, {
      correlationId: req.header('x-correlation-id') ?? undefined,
    });
    res.status(200).json(outcome);
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error({ err, path: req.path }, 'delivery-service request error');
    res.status(502).json({ error: err instanceof Error ? err.message : 'Delivery error' });
  });

  return app;
}
