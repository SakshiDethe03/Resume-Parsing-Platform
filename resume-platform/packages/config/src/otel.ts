import { trace, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

export interface TelemetryOptions {
  serviceName: string;
  enabled: boolean;
  otlpEndpoint?: string;
}

export interface TelemetryHandle {
  enabled: boolean;
  shutdown: () => Promise<void>;
}

/**
 * Initializes OpenTelemetry tracing when enabled; returns a safe no-op handle otherwise.
 */
export async function initTelemetry(options: TelemetryOptions): Promise<TelemetryHandle> {
  if (!options.enabled) {
    return {
      enabled: false,
      shutdown: async () => {},
    };
  }

  const baseEndpoint = (options.otlpEndpoint ?? 'http://localhost:4318').replace(/\/$/, '');
  const traceExporter = new OTLPTraceExporter({
    url: `${baseEndpoint}/v1/traces`,
  });

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
    }),
    traceExporter,
  });

  sdk.start();

  return {
    enabled: true,
    shutdown: async () => {
      await sdk.shutdown();
    },
  };
}

export function getTracer(serviceName: string): Tracer {
  return trace.getTracer(serviceName);
}
