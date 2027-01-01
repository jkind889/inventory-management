import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/oauth/authorize", headers: [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ] }];
  },
  // Keep `next dev` from adding standing upgrade instructions to AGENTS.md.
  experimental: { agentUpgrade: false },
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
};
export default nextConfig;
