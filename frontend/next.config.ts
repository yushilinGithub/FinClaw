import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Required for optimised Docker image (copies only the minimal runtime files)
  output: 'standalone',
};

export default nextConfig;
