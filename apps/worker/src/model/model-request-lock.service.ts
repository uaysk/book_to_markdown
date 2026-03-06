import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { randomUUID } from 'crypto';

const LOCK_KEY = 'book2md:model-request-semaphore';
const LOCK_TTL_MS = 15000;
const LOCK_RENEW_MS = 5000;
const LOCK_WAIT_MS = 200;
const SETTINGS_CACHE_TTL_MS = 5000;

@Injectable()
export class ModelRequestLockService implements OnModuleDestroy {
  private readonly redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false
  });
  private concurrencyCache: { value: number; expiresAt: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async runExclusive<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const token = randomUUID();
    throwIfAborted(signal);
    await this.acquire(token, signal);

    const renewTimer = setInterval(() => {
      void this.renew(token);
    }, LOCK_RENEW_MS);

    try {
      return await task();
    } finally {
      clearInterval(renewTimer);
      await this.release(token);
    }
  }

  async onModuleDestroy() {
    await this.redis.quit();
  }

  private async acquire(token: string, signal?: AbortSignal) {
    while (true) {
      throwIfAborted(signal);
      const concurrency = await this.getConcurrency();
      const now = Date.now();
      const acquired = await this.redis.eval(
        `
          redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
          if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
            redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
            redis.call('PEXPIRE', KEYS[1], ARGV[5])
            return 1
          end
          return 0
        `,
        1,
        LOCK_KEY,
        String(now),
        String(now + LOCK_TTL_MS),
        String(concurrency),
        token,
        String(LOCK_TTL_MS * 2)
      );
      if (Number(acquired) === 1) {
        return;
      }
      await sleep(LOCK_WAIT_MS, signal);
    }
  }

  private async renew(token: string) {
    const now = Date.now();
    await this.redis.eval(
      `
        redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
        if redis.call('ZSCORE', KEYS[1], ARGV[3]) then
          redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
          return redis.call('PEXPIRE', KEYS[1], ARGV[4])
        end
        return 0
      `,
      1,
      LOCK_KEY,
      String(now),
      String(now + LOCK_TTL_MS),
      token,
      String(LOCK_TTL_MS * 2)
    );
  }

  private async release(token: string) {
    await this.redis.zrem(LOCK_KEY, token);
  }

  private async getConcurrency() {
    const now = Date.now();
    if (this.concurrencyCache && this.concurrencyCache.expiresAt > now) {
      return this.concurrencyCache.value;
    }

    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'model_request_concurrency' } });
    const raw = (row?.valueJson as { value?: unknown } | null)?.value;
    const parsed = Number(raw ?? env.modelRequestConcurrency ?? 1);
    const value = Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : 1;
    this.concurrencyCache = {
      value,
      expiresAt: now + SETTINGS_CACHE_TTL_MS
    };
    return value;
  }
}

function sleep(ms: number, signal?: AbortSignal) {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (!signal?.aborted) {
    return;
  }
  throw createAbortError(signal);
}

function createAbortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}
