import type { NextConfig } from 'next';

const apiInternalBaseUrl = process.env.API_INTERNAL_BASE_URL ?? 'http://api:4000';
const middlewareClientMaxBodySize = Number.parseInt(
  process.env.MAX_ZIP_SIZE_BYTES ?? process.env.MAX_IMAGE_SIZE_BYTES ?? '10737418240',
  10
);

const nextConfig: NextConfig = {
  transpilePackages: ['@book2md/ui'],
  experimental: {
    webpackBuildWorker: false,
    middlewareClientMaxBodySize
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
