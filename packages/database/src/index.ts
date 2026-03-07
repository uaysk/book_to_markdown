import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';

export function createPrismaAdapter(connectionString: string) {
  return new PrismaPg({ connectionString });
}

export function createConfiguredPrismaClient(connectionString: string) {
  return new PrismaClient({
    adapter: createPrismaAdapter(connectionString)
  });
}
