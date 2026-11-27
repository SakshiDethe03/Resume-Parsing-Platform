import type { Logger } from 'pino';

export interface GracefulShutdownOptions {
  logger: Logger;
  onShutdown: (signal: string) => Promise<void> | void;
  timeoutMs?: number;
}

/**
 * Registers SIGTERM and SIGINT handlers with a bounded shutdown timeout so Cloud Run
 * containers drain in-flight requests/messages cleanly.
 */
export function registerGracefulShutdown(options: GracefulShutdownOptions): () => void {
  const timeoutMs = options.timeoutMs ?? 15_000;
  let shuttingDown = false;

  const handler = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    options.logger.info({ signal }, 'shutdown signal received');

    const forceTimer = setTimeout(() => {
      options.logger.error({ signal, timeoutMs }, 'graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, timeoutMs);
    forceTimer.unref();

    Promise.resolve(options.onShutdown(signal))
      .then(() => {
        clearTimeout(forceTimer);
        options.logger.info({ signal }, 'graceful shutdown completed');
        process.exit(0);
      })
      .catch((err: unknown) => {
        clearTimeout(forceTimer);
        options.logger.error({ err, signal }, 'graceful shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);

  return () => {
    process.off('SIGTERM', handler);
    process.off('SIGINT', handler);
  };
}
