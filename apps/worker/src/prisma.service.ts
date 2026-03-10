import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createPrismaAdapter, ensureDatabaseSchema, PrismaClient } from '@book2md/database';
import { env } from './env';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      adapter: createPrismaAdapter(env.databaseUrl)
    });
  }

  async onModuleInit() {
    await this.$connect();
    await ensureDatabaseSchema(this, {
      cwd: process.cwd(),
      label: 'worker',
      logger: {
        log: (message) => this.logger.log(message),
        warn: (message) => this.logger.warn(message),
        error: (message) => this.logger.error(message)
      }
    });
  }

  async reconnect() {
    try {
      await this.$disconnect();
    } catch {}
    await this.$connect();
  }
}
