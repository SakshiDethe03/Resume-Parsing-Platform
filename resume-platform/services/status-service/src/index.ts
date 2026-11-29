import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { TOPICS, type PlatformEvent } from '@resume-platform/contracts';
import { createQueueClient, type SubscriptionHandle } from '@resume-platform/queue';
import { Redis } from 'ioredis';
import pg from 'pg';
import { Pool as UndiciPool } from 'undici';
import { z } from 'zod';
import { createStatusApp } from './app.js';
import {
  InMemoryBatchEventBroadcaster,
  RedisBatchEventBroadcaster,
  type BatchEventBroadcaster,
} from './broadcaster.js';
import { PostgresStatusRepository } from './repository.js';

const { Pool } = pg;

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('status-service'),
    PORT: z.coerce.number().int().default(4005),
    DELIVERY_SERVICE_URL: z.string().url().default('http://localhost:4004'),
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

  const redisPub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: true });
  const redisSub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: true });

  let broadcaster: BatchEventBroadcaster;
  try {
    await Promise.all([redisPub.connect(), redisSub.connect()]);
    broadcaster = new RedisBatchEventBroadcaster(redisPub, redisSub, logger);
  } catch (err) {
    logger.warn({ err }, 'redis unavailable; using in-memory SSE broadcaster');
    broadcaster = new InMemoryBatchEventBroadcaster();
  }

  const repository = new PostgresStatusRepository(pool);
  const queue = createQueueClient({
    mode: 'pubsub',
    projectId: env.GCP_PROJECT_ID,
    pubsubEmulatorHost: env.PUBSUB_EMULATOR_HOST,
    logger,
  });

  const deliveryUrl = new URL(env.DELIVERY_SERVICE_URL);
  const deliveryPool = new UndiciPool(`${deliveryUrl.protocol}//${deliveryUrl.host}`, {
    connections: 16,
  });

  const subscriptionsConfig: Array<{ subscriptionName: string; topicName: (typeof TOPICS)[keyof typeof TOPICS] }> = [
    { subscriptionName: 'status-service.resume-uploaded', topicName: TOPICS.RESUME_UPLOADED },
    { subscriptionName: 'status-service.resume-text-extracted', topicName: TOPICS.RESUME_TEXT_EXTRACTED },
    { subscriptionName: 'status-service.resume-parsed', topicName: TOPICS.RESUME_PARSED },
    { subscriptionName: 'status-service.resume-delivered', topicName: TOPICS.RESUME_DELIVERED },
    { subscriptionName: 'status-service.resume-failed', topicName: TOPICS.RESUME_FAILED },
  ];

  const handles: SubscriptionHandle[] = await Promise.all(
    subscriptionsConfig.map((sub) =>
      queue.subscribe<PlatformEvent>(
        { subscriptionName: sub.subscriptionName, topicName: sub.topicName, maxMessages: 50 },
        async (event) => {
          const snapshot = await repository.recordEvent(event);
          await broadcaster.publish({
            batchId: event.payload.batchId,
            eventType: event.eventType,
            resumeId: event.payload.resumeId,
            occurredAt: event.occurredAt,
            counts: snapshot.counts,
            totalFiles: snapshot.totalFiles,
          });
        },
      ),
    ),
  );

  const app = createStatusApp({
    logger,
    repository,
    broadcaster,
    queue,
    triggerDeliveryRetry: async (resumeId, correlationId) => {
      const response = await deliveryPool.request({
        path: `/internal/deliveries/${encodeURIComponent(resumeId)}/retry`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': correlationId,
        },
      });
      const text = await response.body.text();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`Delivery retry failed (${response.statusCode}): ${text}`);
      }
    },
  });

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'status-service listening and consuming');
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await Promise.all(handles.map((h) => h.stop()));
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await deliveryPool.close();
      await broadcaster.close();
      await queue.close();
      await pool.end();
      await telemetry.shutdown();
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in status-service:', err);
  process.exit(1);
});
