import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { TOPICS, type ResumeUploadedEvent } from '@resume-platform/contracts';
import { createQueueClient } from '@resume-platform/queue';
import pg from 'pg';
import { z } from 'zod';
import { createParseHealthApp } from './app.js';
import { WorkerPoolTextExtractor } from './extractor.js';
import { DisabledOcrProvider, MockOcrProvider } from './ocr.js';
import { ParseProcessor } from './processor.js';
import { PostgresParseRepository } from './repository.js';
import { GcsObjectStorageClient } from './storage.js';

const { Pool } = pg;

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('parse-service'),
    PORT: z.coerce.number().int().default(4002),
    PUBSUB_SUBSCRIPTION_UPLOADED: z.string().default('parse-service.resume-uploaded'),
    PARSE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(20),
    PARSE_THREAD_POOL_SIZE: z.coerce.number().int().min(1).max(32).default(4),
    MIN_EXTRACTED_CHARS: z.coerce.number().int().min(1).default(50),
    OCR_MODE: z.enum(['disabled', 'mock']).default('disabled'),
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

  const repository = new PostgresParseRepository(pool);
  const storage = new GcsObjectStorageClient({
    bucketName: env.GCS_BUCKET_RAW_RESUMES,
    projectId: env.GCP_PROJECT_ID,
    emulatorHost: env.GCS_EMULATOR_HOST,
  });
  const extractor = new WorkerPoolTextExtractor({
    maxThreads: env.PARSE_THREAD_POOL_SIZE,
  });
  const ocrProvider =
    env.OCR_MODE === 'mock' ? new MockOcrProvider() : new DisabledOcrProvider();

  const queue = createQueueClient({
    mode: 'pubsub',
    projectId: env.GCP_PROJECT_ID,
    pubsubEmulatorHost: env.PUBSUB_EMULATOR_HOST,
    logger,
  });

  const processor = new ParseProcessor({
    logger,
    repository,
    storage,
    extractor,
    ocrProvider,
    queue,
    minExtractedChars: env.MIN_EXTRACTED_CHARS,
  });

  const subscription = await queue.subscribe<ResumeUploadedEvent>(
    {
      subscriptionName: env.PUBSUB_SUBSCRIPTION_UPLOADED,
      topicName: TOPICS.RESUME_UPLOADED,
      maxMessages: env.PARSE_WORKER_CONCURRENCY,
    },
    async (event) => {
      await processor.handleResumeUploaded(event);
    },
  );

  const app = createParseHealthApp({ repository, queue });
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        subscription: env.PUBSUB_SUBSCRIPTION_UPLOADED,
        concurrency: env.PARSE_WORKER_CONCURRENCY,
        threads: env.PARSE_THREAD_POOL_SIZE,
      },
      'parse-service listening and consuming',
    );
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await subscription.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await extractor.destroy();
      await queue.close();
      await pool.end();
      await telemetry.shutdown();
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in parse-service:', err);
  process.exit(1);
});
