import type { Readable } from 'node:stream';
import { Pool } from 'undici';

export interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface UpstreamStreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  stream: Readable;
}

export interface UpstreamClient {
  forwardJson: (options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }) => Promise<UpstreamResponse>;
  openStream?: (options: {
    path: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }) => Promise<UpstreamStreamResponse>;
  ping: () => Promise<boolean>;
  close: () => Promise<void>;
}

export class UndiciUpstreamClient implements UpstreamClient {
  private readonly pool: Pool;

  constructor(baseUrl: string, connections = 64) {
    this.pool = new Pool(baseUrl, {
      connections,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
    });
  }

  async forwardJson(options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }): Promise<UpstreamResponse> {
    const serialized = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const response = await this.pool.request({
      path: options.path,
      method: options.method,
      headers: {
        ...(serialized ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      body: serialized,
      headersTimeout: 10_000,
      bodyTimeout: 15_000,
    });

    const text = await response.body.text();
    let parsed: unknown = text;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    } else {
      parsed = null;
    }

    return {
      statusCode: response.statusCode,
      headers: response.headers,
      body: parsed,
    };
  }

  async openStream(options: {
    path: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<UpstreamStreamResponse> {
    const response = await this.pool.request({
      path: options.path,
      method: 'GET',
      headers: options.headers,
      headersTimeout: 10_000,
      bodyTimeout: 0,
      signal: options.signal,
    });
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      stream: response.body as unknown as Readable,
    };
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.forwardJson({ method: 'GET', path: '/healthz' });
      return res.statusCode >= 200 && res.statusCode < 300;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}
