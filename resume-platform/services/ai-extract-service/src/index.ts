import {
  createLogger,
  initTelemetry,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { TOPICS, type ResumeTextExtractedEvent } from '@resume-platform/contracts';
import { MockLlmProvider, OpenRouterClient, ResumeLlmExtractor } from '@resume-platform/llm';
import { createQueueClient } from '@resume-platform/queue';
import { Redis } from 'ioredis';
import pg from 'pg';
import { z } from 'zod';
import { createAiExtractHealthApp } from './app.js';
import { AiExtractProcessor } from './processor.js';
import {
  InMemoryTokenBucketRateLimiter,
  RedisTokenBucketRateLimiter,
  type RateLimiter,
} from './rate-limiter.js';
import { PostgresAiExtractRepository } from './repository.js';
import { GcsTextBlobReader } from './text-store.js';

const { Pool } = pg;

const BooleanFlag = z.preprocess((v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.trim().toLowerCase() === 'true' || v === '1';
  return false;
}, z.boolean());

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('ai-extract-service'),
    PORT: z.coerce.number().int().default(4003),
    PUBSUB_SUBSCRIPTION_TEXT_EXTRACTED: z
      .string()
      .default('ai-extract-service.resume-text-extracted'),
    AI_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(15),
    LLM_RATE_LIMIT_RPS: z.coerce.number().positive().default(10),
    LLM_RATE_LIMIT_BURST: z.coerce.number().int().min(1).default(25),
    LLM_MOCK_MODE: BooleanFlag.default(true),
    OPENROUTER_BASE_URL: z.string().default('https://openrouter.ai/api/v1'),
    OPENROUTER_API_KEY: z.string().optional(),
    LLM_PRIMARY_MODEL: z.string().default('google/gemini-2.0-flash-001'),
    LLM_FALLBACK_MODEL: z.string().default('openai/gpt-4o-mini'),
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
      capacity: env.LLM_RATE_LIMIT_BURST,
      refillPerSecond: env.LLM_RATE_LIMIT_RPS,
    });
  } catch (err) {
    logger.warn({ err }, 'redis unavailable; falling back to in-memory token bucket limiter');
    rateLimiter = new InMemoryTokenBucketRateLimiter({
      capacity: env.LLM_RATE_LIMIT_BURST,
      refillPerSecond: env.LLM_RATE_LIMIT_RPS,
    });
  }

  let openRouterClient: OpenRouterClient | undefined;
  const llmProvider = (() => {
    if (env.LLM_MOCK_MODE) {
      logger.info('running AI extraction in LLM_MOCK_MODE=true');
      return new MockLlmProvider();
    }
    if (!env.OPENROUTER_API_KEY) {
      throw new Error('OPENROUTER_API_KEY is required when LLM_MOCK_MODE=false');
    }
    openRouterClient = new OpenRouterClient({
      apiKey: env.OPENROUTER_API_KEY,
      baseUrl: env.OPENROUTER_BASE_URL,
    });
    return openRouterClient;
  })();

  const extractor = new ResumeLlmExtractor({
    provider: llmProvider,
    primaryModel: env.LLM_PRIMARY_MODEL,
    fallbackModels: [env.LLM_FALLBACK_MODEL],
    logger,
  });

  const repository = new PostgresAiExtractRepository(pool);
  const textReader = new GcsTextBlobReader({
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

  const processor = new AiExtractProcessor({
    logger,
    repository,
    textReader,
    extractor,
    rateLimiter,
    queue,
  });

  const subscription = await queue.subscribe<ResumeTextExtractedEvent>(
    {
      subscriptionName: env.PUBSUB_SUBSCRIPTION_TEXT_EXTRACTED,
      topicName: TOPICS.RESUME_TEXT_EXTRACTED,
      maxMessages: env.AI_WORKER_CONCURRENCY,
    },
    async (event) => {
      await processor.handleTextExtracted(event);
    },
  );

  const app = createAiExtractHealthApp({ repository, queue });
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        subscription: env.PUBSUB_SUBSCRIPTION_TEXT_EXTRACTED,
        mockMode: env.LLM_MOCK_MODE,
        primaryModel: env.LLM_PRIMARY_MODEL,
      },
      'ai-extract-service listening and consuming',
    );
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await subscription.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await openRouterClient?.close();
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
  console.error('Fatal startup error in ai-extract-service:', err);
  process.exit(1);
});
