import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { TOPICS, type ResumeParsedEvent } from '@resume-platform/contracts';
import { createQueueClient } from '@resume-platform/queue';
import { Redis } from 'ioredis';
import pg from 'pg';
import { z } from 'zod';
import { createDeliveryApp } from './app.js';
import { InMemoryEvaloraClient, UndiciEvaloraClient, type EvaloraClient } from './evalora-client.js';
import { DeliveryProcessor } from './processor.js';
import {
  InMemoryTokenBucketRateLimiter,
  RedisTokenBucketRateLimiter,
  type RateLimiter,
} from './rate-limiter.js';
import { PostgresDeliveryRepository } from './repository.js';

const { Pool } = pg;

const BooleanFlag = z.preprocess((v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.trim().toLowerCase() === 'true' || v === '1';
  return false;
}, z.boolean());

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('delivery-service'),
    PORT: z.coerce.number().int().default(4004),
    PUBSUB_SUBSCRIPTION_PARSED: z.string().default('delivery-service.resume-parsed'),
    DELIVERY_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(15),
    EVALORA_RATE_LIMIT_RPS: z.coerce.number().positive().default(20),
    EVALORA_RATE_LIMIT_BURST: z.coerce.number().int().min(1).default(40),
    EVALORA_API_URL: z.string().default('http://localhost:4099'),
    EVALORA_API_KEY: z.string().optional(),
    EVALORA_MOCK_MODE: BooleanFlag.default(true),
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
    lazyConnect: true,
  });

  let rateLimiter: RateLimiter;
  let redisConnected = false;
  try {
    await redis.connect();
    redisConnected = true;
    rateLimiter = new RedisTokenBucketRateLimiter(redis, {
      capacity: env.EVALORA_RATE_LIMIT_BURST,
      refillPerSecond: env.EVALORA_RATE_LIMIT_RPS,
    });
  } catch (err) {
    logger.warn({ err }, 'redis unavailable; falling back to in-memory Evalora rate limiter');
    rateLimiter = new InMemoryTokenBucketRateLimiter({
      capacity: env.EVALORA_RATE_LIMIT_BURST,
      refillPerSecond: env.EVALORA_RATE_LIMIT_RPS,
    });
  }

  const evaloraClient: EvaloraClient =
    env.EVALORA_API_URL === 'mock://in-memory'
      ? new InMemoryEvaloraClient()
      : new UndiciEvaloraClient({
          baseUrl: env.EVALORA_API_URL,
          defaultApiKey: env.EVALORA_API_KEY,
        });

  const repository = new PostgresDeliveryRepository(pool);
  const queue = createQueueClient({
    mode: 'pubsub',
    projectId: env.GCP_PROJECT_ID,
    pubsubEmulatorHost: env.PUBSUB_EMULATOR_HOST,
    logger,
  });

  const processor = new DeliveryProcessor({
    logger,
    repository,
    evaloraClient,
    rateLimiter,
    queue,
  });

  const subscription = await queue.subscribe<ResumeParsedEvent>(
    {
      subscriptionName: env.PUBSUB_SUBSCRIPTION_PARSED,
      topicName: TOPICS.RESUME_PARSED,
      maxMessages: env.DELIVERY_WORKER_CONCURRENCY,
    },
    async (event) => {
      await processor.handleResumeParsed(event);
    },
  );

  const app = createDeliveryApp({ logger, repository, processor, queue });
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        subscription: env.PUBSUB_SUBSCRIPTION_PARSED,
        evaloraApiUrl: env.EVALORA_API_URL,
        mockMode: env.EVALORA_MOCK_MODE,
      },
      'delivery-service listening and consuming',
    );
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await subscription.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await evaloraClient.close();
      await queue.close();
      if (redisConnected) {
        await redis.quit().catch(() => {});
      }
      await pool.end();
      await telemetry.shutdown();
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in delivery-service:', err);
  process.exit(1);
});
