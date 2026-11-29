import { Writable } from 'node:stream';
import { createLogger } from '@resume-platform/config';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createGatewayApp } from '../app.js';
import { InMemoryClientAuthStore } from '../auth.js';
import type { UpstreamClient } from '../upstream.js';

function createSilentLogger() {
  return createLogger({
    service: 'gateway-test',
    level: 'silent',
    destination: new Writable({ write(_c, _e, cb) { cb(); } }),
  });
}

describe('gateway', () => {
  it('enforces API key authentication and forwards x-client-id to ingest-service', async () => {
    const authStore = new InMemoryClientAuthStore([
      {
        apiKey: 'dev-local-api-key',
        client: { id: '00000000-0000-4000-8000-000000000001', name: 'Local Dev' },
      },
    ]);

    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const mockIngest: UpstreamClient = {
      forwardJson: async (opts) => {
        seenHeaders.push(opts.headers);
        return {
          statusCode: 201,
          headers: {},
          body: { id: 'batch-123', ...(opts.body as Record<string, unknown>) },
        };
      },
      ping: async () => true,
      close: async () => {},
    };

    const app = createGatewayApp({
      logger: createSilentLogger(),
      authStore,
      ingestClient: mockIngest,
    });

    const unauth = await request(app).post('/api/v1/batches').send({});
    expect(unauth.status).toBe(401);

    const badKey = await request(app)
      .post('/api/v1/batches')
      .set('x-api-key', 'wrong-key')
      .send({});
    expect(badKey.status).toBe(401);

    const ok = await request(app)
      .post('/api/v1/batches')
      .set('x-api-key', 'dev-local-api-key')
      .send({ sector: 'Tech', roleTitle: 'SWE', templateId: 'tpl-1' });

    expect(ok.status).toBe(201);
    expect(ok.body.id).toBe('batch-123');
    expect(seenHeaders[0]?.['x-client-id']).toBe('00000000-0000-4000-8000-000000000001');
    expect(seenHeaders[0]?.['x-correlation-id']).toBeTruthy();
  });

  it('returns 429 with Retry-After when client exceeds rate limit', async () => {
    const authStore = new InMemoryClientAuthStore([
      {
        apiKey: 'rate-key',
        client: { id: '00000000-0000-4000-8000-000000000002', name: 'Rate Test' },
      },
    ]);

    const mockIngest: UpstreamClient = {
      forwardJson: async () => ({ statusCode: 200, headers: {}, body: { ok: true } }),
      ping: async () => true,
      close: async () => {},
    };

    const app = createGatewayApp({
      logger: createSilentLogger(),
      authStore,
      ingestClient: mockIngest,
      rateLimitWindowMs: 30_000,
      rateLimitMax: 2,
    });

    await request(app).get('/api/v1/batches/11111111-1111-4111-8111-111111111111').set('x-api-key', 'rate-key');
    await request(app).get('/api/v1/batches/11111111-1111-4111-8111-111111111111').set('x-api-key', 'rate-key');
    const limited = await request(app)
      .get('/api/v1/batches/11111111-1111-4111-8111-111111111111')
      .set('x-api-key', 'rate-key');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('serves /api/v1/auth/me and proxies status-service routes with query params', async () => {
    const authStore = new InMemoryClientAuthStore([
      {
        apiKey: 'status-key',
        client: { id: '00000000-0000-4000-8000-000000000003', name: 'Acme Corp' },
      },
    ]);

    const statusCalls: Array<{ method: string; path: string }> = [];
    const mockIngest: UpstreamClient = {
      forwardJson: async () => ({ statusCode: 200, headers: {}, body: { ok: true } }),
      ping: async () => true,
      close: async () => {},
    };
    const mockStatus: UpstreamClient = {
      forwardJson: async (opts) => {
        statusCalls.push({ method: opts.method, path: opts.path });
        return { statusCode: 200, headers: {}, body: { items: [], total: 0 } };
      },
      ping: async () => true,
      close: async () => {},
    };

    const app = createGatewayApp({
      logger: createSilentLogger(),
      authStore,
      ingestClient: mockIngest,
      statusClient: mockStatus,
    });

    const meRes = await request(app).get('/api/v1/auth/me').set('x-api-key', 'status-key');
    expect(meRes.status).toBe(200);
    expect(meRes.body).toEqual({
      clientId: '00000000-0000-4000-8000-000000000003',
      name: 'Acme Corp',
    });

    const listRes = await request(app)
      .get('/api/v1/batches?limit=10&offset=0')
      .set('x-api-key', 'status-key');
    expect(listRes.status).toBe(200);
    expect(statusCalls[0]).toEqual({ method: 'GET', path: '/v1/batches?limit=10&offset=0' });

    const settingsRes = await request(app).get('/api/v1/settings').set('x-api-key', 'status-key');
    expect(settingsRes.status).toBe(200);
    expect(statusCalls[1]).toEqual({ method: 'GET', path: '/v1/settings' });
  });
});
