import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptDir, '..');
const sourceRoot = path.join(packageDir, 'src', 'generated', 'prisma');
const targetRoot = path.join(packageDir, 'dist', 'generated', 'prisma');

async function copyAssets(sourceDir, targetDir) {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  await mkdir(targetDir, { recursive: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await copyAssets(sourcePath, targetPath);
      continue;
    }

    if (/\.(?:ts|mts|cts)$/.test(entry.name)) {
      continue;
    }

    await cp(sourcePath, targetPath, { force: true });
  }
}

try {
  await copyAssets(sourceRoot, targetRoot);
} catch (error) {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    process.exit(0);
  }
  throw error;
}
