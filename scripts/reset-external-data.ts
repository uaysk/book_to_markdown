import { config } from 'dotenv';
import { Client } from 'pg';
import AWS from 'aws-sdk';

config();

async function resetDb() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  await client.query(`
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
        EXECUTE 'TRUNCATE TABLE ' || quote_ident(r.tablename) || ' CASCADE';
      END LOOP;
    END$$;
  `);

  await client.end();
}

async function resetS3() {
  const required = ['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET'];
  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`${key} is required`);
    }
  }

  const s3 = new AWS.S3({
    endpoint: process.env.S3_ENDPOINT,
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
    s3ForcePathStyle: true,
    signatureVersion: 'v4'
  });

  const bucket = process.env.S3_BUCKET!;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const listed = await s3.listObjectsV2({ Bucket: bucket, MaxKeys: 1000 }).promise();
    const objects = listed.Contents ?? [];
    if (objects.length === 0) break;

    await s3
      .deleteObjects({
        Bucket: bucket,
        Delete: {
          Objects: objects
            .map((obj) => obj.Key)
            .filter((key): key is string => Boolean(key))
            .map((Key) => ({ Key }))
        }
      })
      .promise();

    if (!listed.IsTruncated) break;
  }
}

async function main() {
  await resetDb();
  await resetS3();
  console.log('External DB and S3 data reset completed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
