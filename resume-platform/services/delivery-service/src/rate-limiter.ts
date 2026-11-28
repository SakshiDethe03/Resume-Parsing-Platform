import { setTimeout as delay } from 'node:timers/promises';
import type { Redis } from 'ioredis';

export interface AcquireResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface RateLimiter {
  acquire: (key: string) => Promise<AcquireResult>;
  acquireOrWait: (key: string, maxWaitMs?: number) => Promise<void>;
}

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local last_ts = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  last_ts = now
else
  local elapsed = math.max(0, now - last_ts)
  tokens = math.min(capacity, tokens + elapsed * refill_per_ms)
  last_ts = now
end

if tokens >= 1 then
  tokens = tokens - 1
  redis.call('HMSET', key, 'tokens', tokens, 'ts', last_ts)
  redis.call('PEXPIRE', key, math.ceil((capacity / refill_per_ms) + 5000))
  return {1, 0}
else
  redis.call('HMSET', key, 'tokens', tokens, 'ts', last_ts)
  redis.call('PEXPIRE', key, math.ceil((capacity / refill_per_ms) + 5000))
  local wait_ms = math.ceil((1 - tokens) / refill_per_ms)
  return {0, wait_ms}
end
`;

export class RedisTokenBucketRateLimiter implements RateLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(
    private readonly redis: Redis,
    options: { capacity: number; refillPerSecond: number },
  ) {
    this.capacity = Math.max(1, options.capacity);
    this.refillPerMs = Math.max(0.001, options.refillPerSecond / 1000);
  }

  async acquire(key: string): Promise<AcquireResult> {
    const res = (await this.redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      `tb:${key}`,
      String(this.capacity),
      String(this.refillPerMs),
      String(Date.now()),
    )) as [number, number];

    return {
      allowed: res[0] === 1,
      retryAfterMs: Number(res[1] ?? 0),
    };
  }

  async acquireOrWait(key: string, maxWaitMs = 5000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      const res = await this.acquire(key);
      if (res.allowed) {
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Evalora rate limit exhausted for ${key}; retry after ${res.retryAfterMs}ms`);
      }
      await delay(Math.min(Math.max(res.retryAfterMs, 25), remaining));
    }
  }
}

export class InMemoryTokenBucketRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastTs: number }>();
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(options: { capacity: number; refillPerSecond: number }) {
    this.capacity = Math.max(1, options.capacity);
    this.refillPerMs = Math.max(0.001, options.refillPerSecond / 1000);
  }

  async acquire(key: string): Promise<AcquireResult> {
    const now = Date.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, lastTs: now };
    const elapsed = Math.max(0, now - bucket.lastTs);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
    bucket.lastTs = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(key, bucket);
      return { allowed: true, retryAfterMs: 0 };
    }

    this.buckets.set(key, bucket);
    const retryAfterMs = Math.ceil((1 - bucket.tokens) / this.refillPerMs);
    return { allowed: false, retryAfterMs };
  }

  async acquireOrWait(key: string, maxWaitMs = 5000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      const res = await this.acquire(key);
      if (res.allowed) {
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Evalora rate limit exhausted for ${key}; retry after ${res.retryAfterMs}ms`);
      }
      await delay(Math.min(Math.max(res.retryAfterMs, 10), remaining));
    }
  }
}
