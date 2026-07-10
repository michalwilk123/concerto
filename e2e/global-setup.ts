import { spawn } from "node:child_process";
import fs from "node:fs";
import { request as playwrightRequest } from "@playwright/test";
import {
  E2E_AUTH_DIR,
  E2E_BASE_URL,
  E2E_BETTER_AUTH_SECRET,
  E2E_DATABASE_URL,
  E2E_TEACHER_STORAGE_STATE,
} from "./env";
import { E2E_PASSWORD, E2E_TEACHER_EMAIL } from "./fixtures";

// Runs once before the whole test run (see playwright.config.ts's
// `globalSetup`), AFTER the `webServer` process is already listening (its
// readiness check is a bare TCP connect — see that config's comment for
// why). By the time this function starts, the app is up but its DB schema
// does not exist yet. In order:
//
//   1. wait for the app to actually answer HTTP (first Next dev request can
//      be slow — on-demand route compilation)
//   2. `drizzle-kit push --force` the schema onto the throwaway e2e Postgres
//      (NOT `db:migrate` — broken on a fresh DB, see e2e/README.md)
//   3. run db/e2e-seed.ts (idempotent fixture data)
//   4. wait for /api/health to report 200 (now meaningful, since schema +
//      the recording-sweep heartbeat table exist)
//   5. sign in as the seeded teacher and persist storageState for tests

const sharedEnv = {
  ...process.env,
  DATABASE_URL: E2E_DATABASE_URL,
  BETTER_AUTH_SECRET: E2E_BETTER_AUTH_SECRET,
  BETTER_AUTH_URL: E2E_BASE_URL,
};

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    console.log(`[e2e global-setup] $ ${command} ${args.join(" ")}`);
    const child = spawn(command, args, { stdio: "inherit", env: sharedEnv });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function pollUntil(
  label: string,
  url: string,
  timeoutMs: number,
  isReady: (res: Response) => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let lastStatus: number | undefined;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      lastStatus = res.status;
      if (isReady(res)) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    `[e2e global-setup] timed out waiting for ${label} (${url}). ` +
      `Last status: ${lastStatus ?? "none"}. Last error: ${String(lastError ?? "n/a")}`,
  );
}

export default async function globalSetup(): Promise<void> {
  console.log("[e2e global-setup] waiting for the app to answer HTTP requests...");
  await pollUntil("app boot", `${E2E_BASE_URL}/api/health`, 60_000, () => true);

  console.log("[e2e global-setup] pushing DB schema (drizzle-kit push --force)...");
  await run("bunx", ["drizzle-kit", "push", "--force"]);

  console.log("[e2e global-setup] seeding fixture data (db/e2e-seed.ts)...");
  await run("bun", ["run", "db/e2e-seed.ts"]);

  console.log("[e2e global-setup] waiting for /api/health to report ok...");
  await pollUntil("healthy app", `${E2E_BASE_URL}/api/health`, 90_000, (res) => res.status === 200);

  console.log(`[e2e global-setup] signing in as ${E2E_TEACHER_EMAIL}...`);
  fs.mkdirSync(E2E_AUTH_DIR, { recursive: true });
  const apiContext = await playwrightRequest.newContext({ baseURL: E2E_BASE_URL });
  try {
    const res = await apiContext.post("/api/auth/sign-in/email", {
      data: { email: E2E_TEACHER_EMAIL, password: E2E_PASSWORD },
    });
    if (!res.ok()) {
      throw new Error(`sign-in failed: ${res.status()} ${await res.text()}`);
    }
    await apiContext.storageState({ path: E2E_TEACHER_STORAGE_STATE });

    // Warm the dev server's on-demand route compiler for "/" (redirects
    // into the dashboard) before any test's own clock starts — Next.js dev
    // mode compiles each route on its first hit, which can take 10-20s and
    // would otherwise eat into the per-test timeout.
    console.log("[e2e global-setup] warming up '/' route compile...");
    await apiContext.get("/", { maxRedirects: 5 }).catch(() => {});
  } finally {
    await apiContext.dispose();
  }

  console.log("[e2e global-setup] done.");
}
