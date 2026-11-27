import { Pool } from 'undici';

export interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface UpstreamClient {
  forwardJson: (options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }) => Promise<UpstreamResponse>;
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
