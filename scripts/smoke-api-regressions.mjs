import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { config } from 'dotenv';

const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const sharedRequire = createRequire(new URL('../packages/shared/package.json', import.meta.url));
apiRequire('reflect-metadata');
const {
  assertRequiredEnv,
  readCsvEnv,
  readNumberEnv,
  readOptionalEnv,
  readRequiredEnv
} = sharedRequire('@book2md/shared');
const { plainToInstance } = apiRequire('class-transformer');
const { validate } = apiRequire('class-validator');
const { LoginDto, RegisterDto } = apiRequire('./dist/auth/dto.js');
const { CreateBookDto, SearchBookDto } = apiRequire('./dist/books/dto.js');

await verifyDotenvRegression();
await verifyDtoRegression();

console.log('API env/DTO regression checks passed');

async function verifyDotenvRegression() {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'book2md-dotenv-'));
  const envPath = path.join(tempDir, '.env');
  const scopedEnv = {};

  try {
    writeFileSync(
      envPath,
      [
        'DATABASE_URL=postgresql://postgres:postgres@localhost:5432/book2md',
        'JWT_ACCESS_SECRET=access-secret',
        'MODEL_REQUEST_CONCURRENCY=3',
        'ALLOWED_IMAGE_MIME=image/png, image/jpeg , image/webp',
        'OCR_API_KEY='
      ].join('\n')
    );

    const loaded = config({
      path: envPath,
      processEnv: scopedEnv,
      quiet: true
    });

    assert.equal(loaded.error, undefined);
    assert.equal(readRequiredEnv('DATABASE_URL', scopedEnv), 'postgresql://postgres:postgres@localhost:5432/book2md');
    assert.equal(readRequiredEnv('JWT_ACCESS_SECRET', scopedEnv), 'access-secret');
    assert.equal(readOptionalEnv('OCR_API_KEY', scopedEnv), undefined);
    assert.equal(readNumberEnv('MODEL_REQUEST_CONCURRENCY', 1, scopedEnv), 3);
    assert.deepEqual(readCsvEnv('ALLOWED_IMAGE_MIME', 'image/png', scopedEnv), ['image/png', 'image/jpeg', 'image/webp']);
    assert.doesNotThrow(() => assertRequiredEnv(['DATABASE_URL', 'JWT_ACCESS_SECRET'], scopedEnv));
    assert.throws(() => assertRequiredEnv(['MISSING_ENV'], scopedEnv), /MISSING_ENV/);
    assert.throws(
      () => readNumberEnv('BROKEN_NUMBER', 1, { BROKEN_NUMBER: 'abc' }),
      /BROKEN_NUMBER/
    );
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
}

async function verifyDtoRegression() {
  const register = await transformBody(RegisterDto, {
    email: 'admin@example.com',
    password: 'StrongPass123!',
    extra: 'drop-me'
  });
  assert.equal(register.email, 'admin@example.com');
  assert.equal(register.password, 'StrongPass123!');
  assert.equal('extra' in register, false);

  const login = await transformBody(LoginDto, {
    email: 'admin@example.com',
    password: 'StrongPass123!'
  });
  assert.equal(login.email, 'admin@example.com');

  const createBook = await transformBody(CreateBookDto, {
    title: '미적분학'
  });
  assert.equal(createBook.title, '미적분학');

  const search = await transformBody(SearchBookDto, {
    query: '극한',
    mode: 'semantic'
  });
  assert.equal(search.mode, 'semantic');

  await expectValidationFailure(
    RegisterDto,
    {
      email: 'broken-email',
      password: 'StrongPass123!'
    },
    /email/i
  );
  await expectValidationFailure(
    RegisterDto,
    {
      email: 'admin@example.com',
      password: 'short'
    },
    /8/
  );
  await expectValidationFailure(
    SearchBookDto,
    {
      query: '극한',
      mode: 'vector'
    },
    /mode/i
  );
}

async function transformBody(metatype, value) {
  const instance = plainToInstance(metatype, value);
  const errors = await validate(instance, {
    whitelist: true
  });
  if (errors.length > 0) {
    throw new Error(
      JSON.stringify(
        errors.map((error) => ({
          property: error.property,
          constraints: error.constraints ?? {}
        }))
      )
    );
  }
  return instance;
}

async function expectValidationFailure(metatype, value, pattern) {
  await assert.rejects(
    () => transformBody(metatype, value),
    (error) => {
      const text = formatValidationError(error);
      assert.match(text, pattern);
      return true;
    }
  );
}

function formatValidationError(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
