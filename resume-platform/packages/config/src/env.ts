import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

const BooleanFlagSchema = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  }
  return value;
}, z.boolean());

export const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().min(1).default('resume-platform-service'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1).default('postgres://resume:resume@localhost:5432/resume_platform'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  GCP_PROJECT_ID: z.string().min(1).default('resume-platform-local'),
  PUBSUB_EMULATOR_HOST: z.string().optional(),
  GCS_EMULATOR_HOST: z.string().optional(),
  GCS_BUCKET_RAW_RESUMES: z.string().min(1).default('raw-resumes'),
  OTEL_ENABLED: BooleanFlagSchema.default(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default('http://localhost:4318'),
});

export type BaseEnv = z.infer<typeof BaseEnvSchema>;

/**
 * Loads a local .env file from cwd or ancestor directories (monorepo root)
 * without overriding explicit process environment variables.
 */
export function loadDotenvIfPresent(envPath = '.env'): void {
  const candidates = [
    resolve(process.cwd(), envPath),
    resolve(process.cwd(), '..', envPath),
    resolve(process.cwd(), '../..', envPath),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate, override: false });
      return;
    }
  }
}

/**
 * Validates environment variables against BaseEnvSchema plus optional service-specific Zod fields.
 */
export function loadEnv<TExtra extends z.ZodRawShape = Record<string, never>>(
  extraSchema?: TExtra,
  source: Record<string, string | undefined> = process.env,
): BaseEnv & z.infer<z.ZodObject<TExtra>> {
  const schema = extraSchema ? BaseEnvSchema.extend(extraSchema) : BaseEnvSchema;
  const parsed = schema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return parsed.data as BaseEnv & z.infer<z.ZodObject<TExtra>>;
}
