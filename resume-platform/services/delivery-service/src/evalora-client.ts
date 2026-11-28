import { randomUUID } from 'node:crypto';
import type { EvaloraInterviewContentPayload } from '@resume-platform/contracts';
import { Pool } from 'undici';

export interface EvaloraDeliveryResponse {
  statusCode: number;
  body: string;
}

export class EvaloraDeliveryError extends Error {
  public readonly statusCode?: number;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      code: string;
      retryable: boolean;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = 'EvaloraDeliveryError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface EvaloraClient {
  deliver: (
    payload: EvaloraInterviewContentPayload,
    apiKey?: string | null,
  ) => Promise<EvaloraDeliveryResponse>;
  close: () => Promise<void>;
}

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function parseRetryAfterMs(headerVal: string | string[] | undefined): number | undefined {
  const value = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  return undefined;
}

export class UndiciEvaloraClient implements EvaloraClient {
  private readonly pool: Pool;
  private readonly basePath: string;
  private readonly defaultApiKey?: string;
  private readonly timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    defaultApiKey?: string;
    connections?: number;
    timeoutMs?: number;
  }) {
    const url = new URL(options.baseUrl);
    this.pool = new Pool(`${url.protocol}//${url.host}`, {
      connections: options.connections ?? 32,
      keepAliveTimeout: 30_000,
    });
    this.basePath = url.pathname.replace(/\/$/, '');
    this.defaultApiKey = options.defaultApiKey;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async deliver(
    payload: EvaloraInterviewContentPayload,
    apiKey?: string | null,
  ): Promise<EvaloraDeliveryResponse> {
    const key = apiKey || this.defaultApiKey;
    let statusCode: number;
    let bodyText: string;
    let retryAfterMs: number | undefined;

    try {
      const response = await this.pool.request({
        path: `${this.basePath}/integration/interview-content`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}`, 'x-api-key': key } : {}),
        },
        body: JSON.stringify(payload),
        headersTimeout: this.timeoutMs,
        bodyTimeout: this.timeoutMs,
      });
      statusCode = response.statusCode;
      retryAfterMs = parseRetryAfterMs(response.headers['retry-after']);
      bodyText = await response.body.text();
    } catch (err: unknown) {
      throw new EvaloraDeliveryError(
        `Evalora network failure: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'EVALORA_NETWORK_ERROR',
          retryable: true,
        },
      );
    }

    if (statusCode < 200 || statusCode >= 300) {
      const retryable = RETRYABLE_STATUSES.has(statusCode);
      throw new EvaloraDeliveryError(
        `Evalora HTTP ${statusCode}: ${bodyText.slice(0, 400)}`,
        {
          statusCode,
          code: statusCode === 429 ? 'EVALORA_RATE_LIMIT' : `EVALORA_HTTP_${statusCode}`,
          retryable,
          retryAfterMs,
        },
      );
    }

    return {
      statusCode,
      body: bodyText,
    };
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}

/**
 * In-process mock Evalora client for fast unit testing without binding a TCP port.
 */
export class InMemoryEvaloraClient implements EvaloraClient {
  public readonly delivered = new Map<string, EvaloraInterviewContentPayload>();

  async deliver(payload: EvaloraInterviewContentPayload): Promise<EvaloraDeliveryResponse> {
    const existing = this.delivered.has(payload.externalRef);
    this.delivered.set(payload.externalRef, payload);
    return {
      statusCode: existing ? 200 : 201,
      body: JSON.stringify({
        id: randomUUID(),
        externalRef: payload.externalRef,
        deduplicated: existing,
      }),
    };
  }

  async close(): Promise<void> {}
}
