import { randomUUID } from 'node:crypto';
import type { Logger } from '@resume-platform/config';
import compression from 'compression';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import rateLimit, { type Store } from 'express-rate-limit';
import helmet from 'helmet';
import type { AuthenticatedClient, ClientAuthStore } from './auth.js';
import type { UpstreamClient } from './upstream.js';

export interface GatewayAppDependencies {
  logger: Logger;
  authStore: ClientAuthStore;
  ingestClient: UpstreamClient;
  rateLimitStore?: Store;
  rateLimitWindowMs?: number;
  rateLimitMax?: number;
  corsOrigin?: string;
}

interface RequestWithClient extends Request {
  authClient?: AuthenticatedClient;
  correlationId?: string;
}

function extractApiKey(req: Request): string | null {
  const apiKeyHeader = req.header('x-api-key');
  if (apiKeyHeader && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }

  const authHeader = req.header('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

export function createGatewayApp(deps: GatewayAppDependencies): Express {
  const app = express();
  const windowMs = deps.rateLimitWindowMs ?? 60_000;
  const maxRequests = deps.rateLimitMax ?? 1000;

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({ origin: deps.corsOrigin ?? '*' }));
  app.use(compression());
  app.use(express.json({ limit: '2mb' }));

  app.use((req: RequestWithClient, res: Response, next: NextFunction) => {
    const correlationId = req.header('x-correlation-id') ?? randomUUID();
    req.correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);
    next();
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', service: 'gateway' });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    const [authOk, ingestOk] = await Promise.all([
      deps.authStore.ping(),
      deps.ingestClient.ping(),
    ]);
    const ok = authOk && ingestOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { authDb: authOk, ingestService: ingestOk },
    });
  });

  const limiter = rateLimit({
    windowMs,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: true,
    ...(deps.rateLimitStore ? { store: deps.rateLimitStore } : {}),
    keyGenerator: (req: Request) => extractApiKey(req) ?? req.ip ?? 'anonymous',
    handler: (req: RequestWithClient, res: Response) => {
      const retryAfterSec = Math.max(1, Math.ceil(windowMs / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      deps.logger.warn(
        { path: req.path, correlationId: req.correlationId },
        'rate limit exceeded; shedding load',
      );
      res.status(429).json({
        error: 'Rate limit exceeded',
        retryAfterSeconds: retryAfterSec,
      });
    },
  });

  const requireAuth = async (req: RequestWithClient, res: Response, next: NextFunction) => {
    const rawKey = extractApiKey(req);
    if (!rawKey) {
      res.status(401).json({ error: 'Missing API key' });
      return;
    }

    const client = await deps.authStore.resolveByApiKey(rawKey);
    if (!client) {
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }

    req.authClient = client;
    next();
  };

  async function proxyToIngest(
    req: RequestWithClient,
    res: Response,
    method: 'GET' | 'POST',
    upstreamPath: string,
  ) {
    const client = req.authClient;
    if (!client) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const upstream = await deps.ingestClient.forwardJson({
      method,
      path: upstreamPath,
      ...(method === 'POST' ? { body: req.body } : {}),
      headers: {
        'x-client-id': client.id,
        'x-correlation-id': req.correlationId ?? randomUUID(),
      },
    });

    if (upstream.body === null) {
      res.status(upstream.statusCode).end();
      return;
    }
    res.status(upstream.statusCode).json(upstream.body);
  }

  app.use('/api/v1', limiter, requireAuth);

  app.post('/api/v1/batches', async (req: RequestWithClient, res: Response) => {
    await proxyToIngest(req, res, 'POST', '/v1/batches');
  });

  app.get('/api/v1/batches/:batchId', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyToIngest(req, res, 'GET', `/v1/batches/${batchId}`);
  });

  app.post('/api/v1/batches/:batchId/uploads', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyToIngest(req, res, 'POST', `/v1/batches/${batchId}/uploads`);
  });

  app.post(
    '/api/v1/batches/:batchId/uploads/complete',
    async (req: RequestWithClient, res: Response) => {
      const batchId = encodeURIComponent(String(req.params.batchId));
      await proxyToIngest(req, res, 'POST', `/v1/batches/${batchId}/uploads/complete`);
    },
  );

  app.use((err: unknown, req: RequestWithClient, res: Response, _next: NextFunction) => {
    deps.logger.error(
      { err, path: req.path, correlationId: req.correlationId },
      'unhandled gateway error',
    );
    res.status(502).json({ error: 'Gateway upstream error' });
  });

  return app;
}
