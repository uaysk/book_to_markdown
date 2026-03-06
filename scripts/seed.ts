import { config } from 'dotenv';
import { PrismaClient } from '@prisma/client';

config();

async function main() {
  const prisma = new PrismaClient();

  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS book_chunks_tsv_idx ON "BookChunk" USING GIN (tsv)`
  );

  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
