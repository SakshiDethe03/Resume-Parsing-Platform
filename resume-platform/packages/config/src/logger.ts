import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface CreateLoggerOptions {
  service: string;
  level?: LogLevel;
  redactPaths?: string[];
  destination?: DestinationStream;
}

const DEFAULT_REDACT_PATHS = [
  'apiKey',
  '*.apiKey',
  'evaloraApiKey',
  '*.evaloraApiKey',
  'openrouterApiKey',
  'authorization',
  '*.authorization',
  'headers.authorization',
  'req.headers.authorization',
  'password',
  '*.password',
  'token',
  '*.token',
  'signedUrl',
  '*.signedUrl',
];

const PINO_TO_GCP_SEVERITY: Record<string, string> = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};

/**
 * Creates a structured Pino logger configured for Cloud Run / GCP Cloud Logging
 * with automatic secret and signed-URL redaction.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const pinoOptions: LoggerOptions = {
    name: options.service,
    level: options.level ?? 'info',
    base: {
      service: options.service,
    },
    messageKey: 'message',
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return {
          level: label,
          severity: PINO_TO_GCP_SEVERITY[label] ?? 'DEFAULT',
        };
      },
    },
    redact: {
      paths: [...DEFAULT_REDACT_PATHS, ...(options.redactPaths ?? [])],
      censor: '[REDACTED]',
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export interface LogContext {
  correlationId?: string;
  batchId?: string;
  resumeId?: string;
  clientId?: string;
}

export function withLogContext(logger: Logger, context: LogContext): Logger {
  return logger.child(context);
}

export type { Logger };
