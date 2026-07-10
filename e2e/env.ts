// Shared connection constants for the Playwright E2E harness — single
// source of truth for playwright.config.ts (webServer env) and
// e2e/global-setup.ts (schema push + seed + login), so they can never drift
// out of sync. Override any of these via env vars if you need non-default
// ports (e.g. running two harnesses at once).
import path from "node:path";

export const E2E_APP_PORT = Number(process.env.E2E_APP_PORT || 3100);
export const E2E_BASE_URL = process.env.E2E_BASE_URL || `http://127.0.0.1:${E2E_APP_PORT}`;

// Matches docker-compose.e2e.yml's `postgres` service (port 5439, db
// concerto_e2e) — a throwaway Postgres, isolated from the dev stack's
// concerto-test-postgres-1 (port 5433).
export const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL || "postgresql://concerto:concerto@127.0.0.1:5439/concerto_e2e";

// Any fixed dev-only value works — better-auth only needs *a* secret to sign
// session cookies, and this database/deployment never sees real users.
export const E2E_BETTER_AUTH_SECRET =
  process.env.E2E_BETTER_AUTH_SECRET || "e2e-dev-secret-not-for-prod";

export const E2E_AUTH_DIR = path.join(__dirname, ".auth");
export const E2E_TEACHER_STORAGE_STATE = path.join(E2E_AUTH_DIR, "teacher.json");
