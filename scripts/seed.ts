import { config } from 'dotenv';
import { createConfiguredPrismaClient } from '@book2md/database';

config({ quiet: true });

async function main() {
  const prisma = createConfiguredPrismaClient(process.env.DATABASE_URL!);

  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS book_chunks_tsv_idx ON "BookChunk" USING GIN (tsv)`
  );

  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
