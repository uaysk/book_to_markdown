import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { env } from '../env';

const LOCK_KEY = 'book2md:model-request-lock';
const LOCK_TTL_MS = 15000;
const LOCK_RENEW_MS = 5000;
const LOCK_WAIT_MS = 200;

@Injectable()
export class ModelRequestLockService implements OnModuleDestroy {
  private readonly redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false
  });

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    await this.acquire(token);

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

  private async acquire(token: string) {
    while (true) {
      const acquired = await this.redis.set(LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX');
      if (acquired === 'OK') {
        return;
      }
      await sleep(LOCK_WAIT_MS);
    }
  }

  private async renew(token: string) {
    await this.redis.eval(
      `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('pexpire', KEYS[1], ARGV[2])
        end
        return 0
      `,
      1,
      LOCK_KEY,
      token,
      String(LOCK_TTL_MS)
    );
  }

  private async release(token: string) {
    await this.redis.eval(
      `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('del', KEYS[1])
        end
        return 0
      `,
      1,
      LOCK_KEY,
      token
    );
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
