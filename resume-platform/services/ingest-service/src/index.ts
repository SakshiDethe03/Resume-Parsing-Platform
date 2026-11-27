import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { createQueueClient } from '@resume-platform/queue';
import pg from 'pg';
import { z } from 'zod';
import { createIngestApp } from './app.js';
import { PostgresIngestRepository } from './repository.js';
import { GcsStorageUrlProvider } from './storage.js';

const { Pool } = pg;

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('ingest-service'),
    PORT: z.coerce.number().int().default(4001),
    SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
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

  const repository = new PostgresIngestRepository(pool);
  const storage = new GcsStorageUrlProvider({
    bucketName: env.GCS_BUCKET_RAW_RESUMES,
    projectId: env.GCP_PROJECT_ID,
    emulatorHost: env.GCS_EMULATOR_HOST,
  });
  const queue = createQueueClient({
    mode: 'pubsub',
    projectId: env.GCP_PROJECT_ID,
    pubsubEmulatorHost: env.PUBSUB_EMULATOR_HOST,
    logger,
  });

  const app = createIngestApp({
    logger,
    repository,
    storage,
    queue,
    signedUrlTtlSeconds: env.SIGNED_URL_TTL_SECONDS,
  });

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'ingest-service listening');
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await queue.close();
      await pool.end();
      await telemetry.shutdown();
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in ingest-service:', err);
  process.exit(1);
});
