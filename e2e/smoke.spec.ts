import { expect, test } from "@playwright/test";

// The ONE dummy test for this harness. It is deliberately NOT a feature
// test — its only job is to prove the real, booted service (started by
// playwright.config.ts's `webServer`, schema-pushed and seeded by
// global-setup.ts) is reachable both as an API and as a rendered page, with
// E2E_STUB_EXTERNALS=true and zero RealtimeKit/S3 credentials. Green here
// means: the harness works. See e2e/README.md for what's covered next.
test("the booted app answers both an API health check and a real page load", async ({
  page,
  request,
}) => {
  const health = await request.get("/api/health");
  expect(health.status(), "GET /api/health should be 200 once schema+seed have landed").toBe(200);
  const body = (await health.json()) as { status?: string };
  expect(body.status).toBe("ok");

  // The context is already authenticated (storageState, see global-setup.ts
  // signing in the seeded teacher), so "/" redirects into the dashboard
  // rather than /login — either destination proves the browser reached a
  // real rendered page served by the app, not a stub or an error screen.
  const response = await page.goto("/");
  expect(response?.ok(), `navigation to / should succeed, landed on ${page.url()}`).toBeTruthy();

  const bodyText = await page.locator("body").innerText();
  expect(bodyText.trim().length).toBeGreaterThan(0);
});
