import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const configDir = path.dirname(fileURLToPath(import.meta.url));
const apiInternalBaseUrl = process.env.API_INTERNAL_BASE_URL ?? 'http://api:4000';
const proxyClientMaxBodySize = Number.parseInt(
  process.env.MAX_ZIP_SIZE_BYTES ?? process.env.MAX_IMAGE_SIZE_BYTES ?? '10737418240',
  10
);

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(configDir, '../..'),
  transpilePackages: ['@book2md/shared', '@book2md/ui'],
  experimental: {
    webpackBuildWorker: false,
    proxyClientMaxBodySize
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${apiInternalBaseUrl}/:path*`
      }
    ];
  }
};

export default nextConfig;
