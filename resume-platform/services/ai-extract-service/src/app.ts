import type { QueueClient } from '@resume-platform/queue';
import express, { type Express, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { AiExtractRepository } from './repository.js';

export interface AiExtractHealthAppDependencies {
  repository: AiExtractRepository;
  queue: QueueClient;
}

export function createAiExtractHealthApp(deps: AiExtractHealthAppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'ai-extract-service' });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    const [dbOk, queueOk] = await Promise.all([deps.repository.ping(), deps.queue.ping()]);
    const ok = dbOk && queueOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { database: dbOk, queue: queueOk },
    });
  });

  return app;
}
