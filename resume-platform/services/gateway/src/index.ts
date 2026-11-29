import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { Redis } from 'ioredis';
import pg from 'pg';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { z } from 'zod';
import { createGatewayApp } from './app.js';
import { PostgresClientAuthStore } from './auth.js';
import { UndiciUpstreamClient } from './upstream.js';

const { Pool } = pg;

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('gateway'),
    PORT: z.coerce.number().int().default(4000),
    INGEST_SERVICE_URL: z.string().url().default('http://localhost:4001'),
    STATUS_SERVICE_URL: z.string().url().default('http://localhost:4005'),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(1000),
    CORS_ORIGIN: z.string().default('*'),
  });

  const logger = createLogger({
    service: env.SERVICE_NAME,
    level: env.LOG_LEVEL,
  });

  const telemetry = await initTelemetry({
    serviceName: env.SERVICE_NAME,
    enabled: env.OTEL_ENABLED,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  });

  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX,
  });

  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  let rateLimitStore: RedisStore | undefined;
  try {
    await redis.connect();
    rateLimitStore = new RedisStore({
      sendCommand: (...args: string[]) => {
        const [command, ...rest] = args;
        if (!command) {
          throw new Error('Redis command missing');
        }
        return redis.call(command, ...rest) as Promise<RedisReply>;
      },
      prefix: 'rl:gateway:',
    });
  } catch (err) {
    logger.warn({ err }, 'redis unavailable at startup; falling back to in-memory rate limit store');
  }

  const authStore = new PostgresClientAuthStore(pool);
  const ingestClient = new UndiciUpstreamClient(env.INGEST_SERVICE_URL);
  const statusClient = new UndiciUpstreamClient(env.STATUS_SERVICE_URL);

  const app = createGatewayApp({
    logger,
    authStore,
    ingestClient,
    statusClient,
    rateLimitStore,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    rateLimitMax: env.RATE_LIMIT_MAX,
    corsOrigin: env.CORS_ORIGIN,
  });

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        ingestServiceUrl: env.INGEST_SERVICE_URL,
        statusServiceUrl: env.STATUS_SERVICE_URL,
      },
      'gateway listening',
    );
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await ingestClient.close();
      await statusClient.close();
      await redis.quit().catch(() => {});
      await pool.end();
      await telemetry.shutdown();
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in gateway:', err);
  process.exit(1);
});
