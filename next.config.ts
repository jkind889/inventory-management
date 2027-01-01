import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Keep `next dev` from adding standing upgrade instructions to AGENTS.md.
  experimental: { agentUpgrade: false },
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
};
export default nextConfig;
