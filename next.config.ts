import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    reactCompiler: true,
  },
  // E2E harness isolation only (see e2e/README.md / playwright.config.ts):
  // keeps the harness's build cache out of the shared `.next/` dir, which
  // the dev Docker container writes to as root (and which other concurrent
  // work may have running) — avoids EACCES + avoids two Next dev processes
  // fighting over the same cache. Unset in normal dev/prod, so this is a
  // no-op there.
  ...(process.env.E2E_NEXT_DIST_DIR ? { distDir: process.env.E2E_NEXT_DIST_DIR } : {}),
};

export default nextConfig;
