import type { NextConfig } from "next";

// The /api/* surface is handled by src/app/api/[...path]/route.ts — a proxy to
// the Fastify daemon that requires and forwards the browser bearer. Next.config
// rewrites cannot set request headers, so the BFF owns the auth boundary.
const nextConfig: NextConfig = {
  // Turbopack's workspace-root auto-detection picks the repo root (it wins the
  // multi-lockfile heuristic), which breaks module resolution for this app's
  // routes. Pin the dashboard as the project root.
  turbopack: {
    root: __dirname,
  },
};

export default nextConfig;