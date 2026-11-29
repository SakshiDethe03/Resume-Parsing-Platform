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
  statusClient?: UpstreamClient;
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

  if (req.path.endsWith('/events') && typeof req.query.apiKey === 'string') {
    const token = req.query.apiKey.trim();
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
  app.use(
    compression({
      filter: (req, res) => {
        if (req.path.endsWith('/events')) return false;
        return compression.filter(req, res);
      },
    }),
  );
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
    const [authOk, ingestOk, statusOk] = await Promise.all([
      deps.authStore.ping(),
      deps.ingestClient.ping(),
      deps.statusClient ? deps.statusClient.ping() : Promise.resolve(true),
    ]);
    const ok = authOk && ingestOk && statusOk;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      checks: { authDb: authOk, ingestService: ingestOk, statusService: statusOk },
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

  async function proxyRequest(
    clientUpstream: UpstreamClient | undefined,
    req: RequestWithClient,
    res: Response,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    upstreamPath: string,
  ) {
    if (!clientUpstream) {
      res.status(503).json({ error: 'Upstream service unavailable' });
      return;
    }

    const client = req.authClient;
    if (!client) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const upstream = await clientUpstream.forwardJson({
      method,
      path: upstreamPath,
      ...(method === 'POST' || method === 'PUT' || method === 'PATCH' ? { body: req.body } : {}),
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

  function querySuffix(req: Request): string {
    const idx = req.originalUrl.indexOf('?');
    return idx >= 0 ? req.originalUrl.slice(idx) : '';
  }

  app.use('/api/v1', limiter, requireAuth);

  app.get('/api/v1/auth/me', (req: RequestWithClient, res: Response) => {
    res.status(200).json({
      clientId: req.authClient?.id,
      name: req.authClient?.name,
    });
  });

  app.post('/api/v1/batches', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.ingestClient, req, res, 'POST', '/v1/batches');
  });

  app.get('/api/v1/batches', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.statusClient, req, res, 'GET', `/v1/batches${querySuffix(req)}`);
  });

  app.get('/api/v1/batches/:batchId', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyRequest(deps.ingestClient, req, res, 'GET', `/v1/batches/${batchId}`);
  });

  app.get('/api/v1/batches/:batchId/summary', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyRequest(deps.statusClient, req, res, 'GET', `/v1/batches/${batchId}/summary`);
  });

  app.get('/api/v1/batches/:batchId/events', async (req: RequestWithClient, res: Response) => {
    if (!deps.statusClient?.openStream) {
      res.status(503).json({ error: 'Status SSE stream unavailable' });
      return;
    }
    const client = req.authClient;
    if (!client) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const batchId = encodeURIComponent(String(req.params.batchId));
    const controller = new AbortController();
    req.on('close', () => controller.abort());

    const upstream = await deps.statusClient.openStream({
      path: `/v1/batches/${batchId}/events`,
      headers: {
        'x-client-id': client.id,
        'x-correlation-id': req.correlationId ?? randomUUID(),
      },
      signal: controller.signal,
    });

    if (upstream.statusCode !== 200) {
      res.status(upstream.statusCode).end();
      upstream.stream.destroy();
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    upstream.stream.pipe(res);
  });

  app.get('/api/v1/batches/:batchId/resumes', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyRequest(
      deps.statusClient,
      req,
      res,
      'GET',
      `/v1/batches/${batchId}/resumes${querySuffix(req)}`,
    );
  });

  app.post('/api/v1/batches/:batchId/uploads', async (req: RequestWithClient, res: Response) => {
    const batchId = encodeURIComponent(String(req.params.batchId));
    await proxyRequest(deps.ingestClient, req, res, 'POST', `/v1/batches/${batchId}/uploads`);
  });

  app.post(
    '/api/v1/batches/:batchId/uploads/complete',
    async (req: RequestWithClient, res: Response) => {
      const batchId = encodeURIComponent(String(req.params.batchId));
      await proxyRequest(
        deps.ingestClient,
        req,
        res,
        'POST',
        `/v1/batches/${batchId}/uploads/complete`,
      );
    },
  );

  app.get('/api/v1/resumes/:resumeId', async (req: RequestWithClient, res: Response) => {
    const resumeId = encodeURIComponent(String(req.params.resumeId));
    await proxyRequest(deps.statusClient, req, res, 'GET', `/v1/resumes/${resumeId}`);
  });

  app.patch('/api/v1/resumes/:resumeId', async (req: RequestWithClient, res: Response) => {
    const resumeId = encodeURIComponent(String(req.params.resumeId));
    await proxyRequest(deps.statusClient, req, res, 'PATCH', `/v1/resumes/${resumeId}`);
  });

  app.get('/api/v1/failures', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.statusClient, req, res, 'GET', `/v1/failures${querySuffix(req)}`);
  });

  app.post('/api/v1/failures/retry', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.statusClient, req, res, 'POST', '/v1/failures/retry');
  });

  app.get('/api/v1/settings', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.statusClient, req, res, 'GET', '/v1/settings');
  });

  app.put('/api/v1/settings', async (req: RequestWithClient, res: Response) => {
    await proxyRequest(deps.statusClient, req, res, 'PUT', '/v1/settings');
  });

  app.use((err: unknown, req: RequestWithClient, res: Response, _next: NextFunction) => {
    deps.logger.error(
      { err, path: req.path, correlationId: req.correlationId },
      'unhandled gateway error',
    );
    res.status(502).json({ error: 'Gateway upstream error' });
  });

  return app;
}
