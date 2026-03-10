import { PrismaPg } from '@prisma/adapter-pg';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';

const SCHEMA_LOCK_KEY = 4242031107;
const REQUIRED_TABLES = [
  'User',
  'Book',
  'BookUploadJob',
  'BookPage',
  'BookChapter',
  'BookFullDocument',
  'BookChunk',
  'BookConceptSnapshot',
  'JobEvent',
  'SystemSetting',
  'ModelCapabilitiesCache'
] as const;

const REQUIRED_COLUMNS = [
  { table: 'BookChunk', column: 'pageOrder' },
  { table: 'BookChunk', column: 'sourcePath' },
  { table: 'BookConceptSnapshot', column: 'status' },
  { table: 'BookConceptSnapshot', column: 'payload' }
] as const;

type SchemaBootstrapOptions = {
  cwd?: string;
  label?: string;
  logger?: {
    info?: (message: string) => void;
    log?: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  schemaPath?: string;
};

export function createPrismaAdapter(connectionString: string) {
  return new PrismaPg({ connectionString });
}

export function createConfiguredPrismaClient(connectionString: string) {
  return new PrismaClient({
    adapter: createPrismaAdapter(connectionString)
  });
}

export async function ensureDatabaseSchema(client: PrismaClient, options?: SchemaBootstrapOptions) {
  const cwd = options?.cwd ?? process.cwd();
  const schemaPath = options?.schemaPath ?? resolve(cwd, 'prisma/schema.prisma');
  const logger = options?.logger ?? console;
  const info = logger.info ?? logger.log ?? console.log;
  const label = options?.label ?? 'database';

  if (!existsSync(schemaPath)) {
    throw new Error(`Prisma schema file not found: ${schemaPath}`);
  }

  if (await hasRequiredSchema(client)) {
    await ensureTextSearchIndex(client);
    return { changed: false };
  }

  await client.$executeRawUnsafe(`SELECT pg_advisory_lock(${SCHEMA_LOCK_KEY})`);
  try {
    if (await hasRequiredSchema(client)) {
      await ensureTextSearchIndex(client);
      return { changed: false };
    }

    logger.warn(`[${label}] database schema is missing or outdated. Running prisma db push.`);
    await runPrismaDbPush(cwd, schemaPath);
    await ensureTextSearchIndex(client);

    if (!(await hasRequiredSchema(client))) {
      throw new Error('Database schema bootstrap finished but required tables or columns are still missing.');
    }

    info(`[${label}] database schema bootstrap completed.`);
    return { changed: true };
  } finally {
    await client.$executeRawUnsafe(`SELECT pg_advisory_unlock(${SCHEMA_LOCK_KEY})`);
  }
}

async function hasRequiredSchema(client: PrismaClient) {
  const tableList = REQUIRED_TABLES.map((table) => `'${table}'`).join(', ');
  const tables = await client.$queryRawUnsafe<Array<{ table_name: string }>>(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN (${tableList})
  `);
  const existingTables = new Set(tables.map((row) => row.table_name));
  if (REQUIRED_TABLES.some((table) => !existingTables.has(table))) {
    return false;
  }

  const columns = await client.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'BookChunk' AND column_name IN ('pageOrder', 'sourcePath'))
        OR
        (table_name = 'BookConceptSnapshot' AND column_name IN ('status', 'payload'))
      )
  `);

  const existingColumns = new Set(columns.map((row) => `${row.table_name}.${row.column_name}`));
  return REQUIRED_COLUMNS.every((entry) => existingColumns.has(`${entry.table}.${entry.column}`));
}

async function ensureTextSearchIndex(client: PrismaClient) {
  await client.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS book_chunks_tsv_idx ON "BookChunk" USING GIN (tsv)`
  );
}

async function runPrismaDbPush(cwd: string, schemaPath: string) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = ['exec', '-w', '@book2md/database', 'prisma', '--', 'db', 'push', '--schema', schemaPath, '--skip-generate'];

  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(npmCmd, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }

      reject(
        new Error(
          `prisma db push failed with exit code ${code}\n${[stdout.trim(), stderr.trim()].filter(Boolean).join('\n')}`
        )
      );
    });
  });
}
