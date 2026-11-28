import {
  createLogger,
  loadDotenvIfPresent,
  loadEnv,
  registerGracefulShutdown,
} from '@resume-platform/config';
import { z } from 'zod';
import { createMockEvaloraApp } from './mock-evalora.js';

async function main() {
  loadDotenvIfPresent();

  const env = loadEnv({
    SERVICE_NAME: z.string().default('mock-evalora'),
    MOCK_EVALORA_PORT: z.coerce.number().int().min(1).max(65535).default(4099),
    MOCK_EVALORA_API_KEY: z.string().optional(),
    MOCK_EVALORA_LATENCY_MS: z.coerce.number().int().min(0).default(0),
    MOCK_EVALORA_FAIL_RATE: z.coerce.number().min(0).max(1).default(0),
    MOCK_EVALORA_RATE_LIMIT_RPS: z.coerce.number().positive().optional(),
  });

  const logger = createLogger({
    service: env.SERVICE_NAME,
    level: env.LOG_LEVEL,
  });

  const app = createMockEvaloraApp({
    logger,
    expectedApiKey: env.MOCK_EVALORA_API_KEY,
    latencyMs: env.MOCK_EVALORA_LATENCY_MS,
    failRate: env.MOCK_EVALORA_FAIL_RATE,
    rateLimitRps: env.MOCK_EVALORA_RATE_LIMIT_RPS,
  });

  const server = app.listen(env.MOCK_EVALORA_PORT, () => {
    logger.info({ port: env.MOCK_EVALORA_PORT }, 'mock Evalora Core API listening');
  });

  registerGracefulShutdown({
    logger,
    onShutdown: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  });
}

main().catch((err) => {
  console.error('Fatal startup error in mock-evalora:', err);
  process.exit(1);
});
