import type { NextConfig } from 'next';

const apiInternalBaseUrl = process.env.API_INTERNAL_BASE_URL ?? 'http://api:4000';

const nextConfig: NextConfig = {
  transpilePackages: ['@book2md/ui'],
  experimental: {
    webpackBuildWorker: false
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
