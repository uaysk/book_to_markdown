import { Injectable, OnModuleInit } from '@nestjs/common';
import { createPrismaAdapter, PrismaClient } from '@book2md/database';
import { env } from './env';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor() {
    super({
      adapter: createPrismaAdapter(env.databaseUrl)
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async reconnect() {
    try {
      await this.$disconnect();
    } catch {}
    await this.$connect();
  }
}
