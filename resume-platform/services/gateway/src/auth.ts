import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

export interface AuthenticatedClient {
  id: string;
  name: string;
}

export interface ClientAuthStore {
  resolveByApiKey: (rawApiKey: string) => Promise<AuthenticatedClient | null>;
  ping: () => Promise<boolean>;
}

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export class PostgresClientAuthStore implements ClientAuthStore {
  private readonly cache = new Map<string, { client: AuthenticatedClient; expiresAt: number }>();
  private readonly cacheTtlMs = 60_000;

  constructor(private readonly pool: Pool) {}

  async resolveByApiKey(rawApiKey: string): Promise<AuthenticatedClient | null> {
    const keyHash = hashApiKey(rawApiKey);
    const cached = this.cache.get(keyHash);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.client;
    }

    const result = await this.pool.query<{ id: string; name: string }>(
      'SELECT id, name FROM clients WHERE api_key_hash = $1 LIMIT 1',
      [keyHash],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }

    const client = { id: row.id, name: row.name };
    this.cache.set(keyHash, { client, expiresAt: Date.now() + this.cacheTtlMs });
    return client;
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}

export class InMemoryClientAuthStore implements ClientAuthStore {
  private readonly clientsByHash = new Map<string, AuthenticatedClient>();

  constructor(initialKeys: Array<{ apiKey: string; client: AuthenticatedClient }> = []) {
    for (const item of initialKeys) {
      this.clientsByHash.set(hashApiKey(item.apiKey), item.client);
    }
  }

  async resolveByApiKey(rawApiKey: string): Promise<AuthenticatedClient | null> {
    return this.clientsByHash.get(hashApiKey(rawApiKey)) ?? null;
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
