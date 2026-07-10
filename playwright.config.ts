import { defineConfig, devices } from "@playwright/test";
import {
  E2E_APP_PORT,
  E2E_BASE_URL,
  E2E_BETTER_AUTH_SECRET,
  E2E_DATABASE_URL,
  E2E_TEACHER_STORAGE_STATE,
} from "./e2e/env";

// Playwright config for the E2E harness. See e2e/README.md for the full
// picture. Topology in one sentence: docker-compose.e2e.yml brings up a
// throwaway Postgres; Playwright's `webServer` below boots the *real* app
// (via `bun run dev`, i.e. server.mjs — the exact same entrypoint used in
// dev/prod) against that Postgres with E2E_STUB_EXTERNALS=true; globalSetup
// pushes the schema, seeds fixture data, and signs in before any test runs.
//
// `E2E_STUB_EXTERNALS=true` deactivates real Cloudflare RealtimeKit and R2/S3
// calls (see lib/e2e-stub.ts, lib/realtimekit.ts, lib/s3-client.ts) so the
// whole thing boots with zero external credentials.
export default defineConfig({
  testDir: "./e2e",
  // Generous: the app runs in Next.js dev mode (not a production build), so
  // the first hit of any given route pays an on-demand compile cost (can be
  // 10-20s) on top of normal test time.
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: [["html", { outputFolder: "playwright-report", open: "never" }], ["list"]],
  outputDir: "test-results",
  globalSetup: "./e2e/global-setup.ts",

  use: {
    baseURL: E2E_BASE_URL,
    trace: "retain-on-failure",
    storageState: E2E_TEACHER_STORAGE_STATE,
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],

  // Boots the real Next.js app (server.mjs) the same way `bun run dev` does
  // in normal development — this IS the "service must actually boot and
  // serve" requirement. `docker compose ... up -d --wait postgres` (see the
  // test:e2e npm script) must have already started Postgres before this
  // runs; DATABASE_URL below points at that container's host-exposed port.
  //
  // Uses `port` (bare TCP-connect check), NOT `url`: Playwright runs
  // globalSetup.ts (which pushes the DB schema and seeds fixtures) AFTER
  // this webServer is considered ready, and /api/health legitimately 503s
  // until that schema exists (see app/api/health/route.ts) — so an `url`
  // check against it would deadlock waiting for a 2xx that can't happen yet.
  // globalSetup.ts does its own polling of /api/health for a real 200 once
  // it's actually meaningful.
  webServer: {
    command: "bun run dev",
    port: E2E_APP_PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      E2E_STUB_EXTERNALS: "true",
      DATABASE_URL: E2E_DATABASE_URL,
      BETTER_AUTH_SECRET: E2E_BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: E2E_BASE_URL,
      HOST: "127.0.0.1",
      PORT: String(E2E_APP_PORT),
      // Isolates this run's Next.js build cache from the shared dev
      // container's `.next/` — see next.config.ts.
      E2E_NEXT_DIST_DIR: ".next-e2e",
    },
  },
});
