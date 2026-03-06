import { config } from 'dotenv';
import { PrismaClient, UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';

config();

async function main() {
  const prisma = new PrismaClient();

  const email = process.env.SEED_ADMIN_EMAIL ?? 'admin@example.com';
  const password = process.env.SEED_ADMIN_PASSWORD ?? 'admin1234';

  const existing = await prisma.user.findUnique({ where: { email } });
  if (!existing) {
    await prisma.user.create({
      data: {
        email,
        passwordHash: await bcrypt.hash(password, 10),
        role: UserRole.ADMIN
      }
    });
    console.log(`Seeded admin account: ${email}`);
  }

  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS book_chunks_tsv_idx ON "BookChunk" USING GIN (tsv)`
  );

  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
