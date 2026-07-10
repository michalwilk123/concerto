# E2E harness

A Playwright harness whose defining requirement is: **the service must
actually boot and serve**, with Cloudflare RealtimeKit and R2/S3
temporarily deactivated via config so no real credentials are needed.

This is a harness + one dummy smoke test, not a feature-test suite. Real
feature tests (login flows, meetings, audio, etc.) are a follow-up — see
"What's next" below.

## Run it

```bash
bun run test:e2e
```

That's the one command. It will:

1. Bring up a throwaway Postgres (`docker-compose.e2e.yml`, isolated Compose
   project `concerto-e2e`, host port `5439` — does not touch the dev stack's
   `concerto-test-postgres-1` / port `5433`, or `rlc-e2e-postgres-1`).
2. Boot the **real app** (`bun run dev`, i.e. `server.mjs` — the same
   entrypoint used in dev/prod) via Playwright's `webServer`, with
   `E2E_STUB_EXTERNALS=true` and zero RTK/S3 env vars.
3. Push the DB schema (`drizzle-kit push --force`) and seed fixture data
   (`db/e2e-seed.ts`), then sign in as a seeded teacher and save
   `storageState` — see `e2e/global-setup.ts`.
4. Run the Playwright suite (currently: `e2e/smoke.spec.ts`).
5. Tear the Postgres container back down (`down -v`) — no leftover
   containers/volumes.

First-time setup, if you haven't already:

```bash
bun install
bunx playwright install --with-deps chromium
```

Other scripts:

- `bun run test:e2e:ui` — same stack, opens Playwright's UI mode instead of
  headless run (you tear down the Postgres container yourself afterwards
  with `bun run test:e2e:down`).
- `bun run test:e2e:down` — manually tear down the e2e Postgres if a run got
  interrupted.

## Topology (and why)

Two moving pieces, deliberately not more:

- **Postgres**: a throwaway container, brought up once per run by
  `docker-compose.e2e.yml` (project name `concerto-e2e`, `tmpfs` data dir —
  nothing persists, `down -v` leaves zero trace).
- **The app**: started by Playwright's own `webServer` config
  (`playwright.config.ts`) running `bun run dev` **on the host**, not in a
  container. This is the simplest way to satisfy "the service must actually
  boot and serve" — Playwright literally spawns the process and fails the
  whole run if it doesn't come up — without also paying for a
  Next.js/Turbopack Docker image build on every local run.

  `Dockerfile.e2e` + the `app` service in `docker-compose.e2e.yml` (behind
  the `full` Compose profile) are an **optional, fully-containerized
  alternative** to the above, useful for CI runners without `bun` or as a
  parity check that the app really does run fine in a container with only
  the stub env. Default `bun run test:e2e` does not use them. To try the
  full-container path:

  ```bash
  docker compose -f docker-compose.e2e.yml --profile full up --build
  # app now serving on http://127.0.0.1:3100 with E2E_STUB_EXTERNALS=true
  ```

### Why `webServer` uses `port`, not `url`

Playwright runs `globalSetup.ts` **after** `webServer` is considered ready.
`globalSetup.ts` is what pushes the DB schema — so at the moment
`webServer`'s readiness check runs, the schema doesn't exist yet, and
`GET /api/health` legitimately returns `503` (it queries the
`subsystem_heartbeat` table, which doesn't exist pre-push). Using
Playwright's `url` health-check mode would deadlock waiting for a `2xx` that
can't happen until *after* the check itself would have unblocked
`globalSetup`. Using `port` (a bare TCP-connect check) sidesteps this: it
only waits for the Next.js dev server's HTTP port to accept connections,
which happens immediately regardless of DB state. `globalSetup.ts` then does
its own polling loop against `/api/health` for a real `200` once that's
actually meaningful.

## The external-service deactivation seam

One flag: `E2E_STUB_EXTERNALS=true` (or `"1"`), read via
`lib/e2e-stub.ts#isE2eStubExternals()`.

- **Defaults OFF.** Unset (or any other value) → identical to today's
  behavior, zero change to dev/prod.
- **Hard-disabled in production**: `isE2eStubExternals()` returns `false`
  whenever `NODE_ENV === "production"`, even if the env var is set there by
  mistake, and logs a loud one-time warning. This must never be able to
  disable real RealtimeKit/S3 calls in a real deployment.

### `lib/realtimekit.ts` (Cloudflare RealtimeKit)

Every Cloudflare-calling function short-circuits to deterministic fake data
shaped exactly like its real return type — no network call:

| Function | Stubbed behavior |
|---|---|
| `createMeeting()` | returns `"e2e-rtk-<counter>"` |
| `addParticipant()` | returns `{ id: "e2e-rtk-participant-<counter>", token: "e2e-fake-rtk-token" }` |
| `removeParticipant()`, `updateParticipantPreset()`, `kickActiveSessionParticipants()`, `kickAllActiveSessionParticipants()` | no-op |
| `listParticipants()`, `listRecordings()` | return `[]` |
| `assertRealtimeKitConfig()` | never throws |

This is enough for `POST /api/room/join` and every server-side RTK path it
calls to succeed (no `502`) with zero Cloudflare credentials.

### `lib/s3-client.ts` (R2/S3)

When the flag is on **and** no real `S3_ENDPOINT` is set, every exported
function short-circuits to a small in-memory fake object store (a
`Map<key, {buffer|filePath, size, contentType, lastModified}>`, scoped to
the Node process) instead of calling R2:

- `putObject` / `getObject` / `deleteObject` / `deleteObjects` / `headObject`
  / `objectExists` / `listObjects` / `copyObject` all operate against that
  map.
- `uploadLargeObject` records the local file path + size instead of
  streaming to R2 (never buffers the whole file).
- `getPresignedGetUrl` returns a deterministic local placeholder URL
  (`http://127.0.0.1:<port>/e2e-stub-s3/object?key=...`) — nothing serves
  that path yet, so it's good enough for endpoints that just need to return
  *some* URL without erroring (e.g. `/api/audio/[id]/url`), but not for
  actually fetching bytes through it. Wiring a route to serve real stubbed
  bytes, or intercepting the URL client-side with `page.route(...)`, is
  real-test follow-up.

**MinIO option**: set `S3_ENDPOINT` (plus `S3_ACCESS_KEY_ID` /
`S3_SECRET_ACCESS_KEY` / `S3_BUCKET_NAME`) and the real S3 client is used
instead of the stub, against your local MinIO — useful once real tests need
actual byte-for-byte upload/download behavior.

## Seed graph (`db/e2e-seed.ts`, fixtures in `e2e/fixtures.ts`)

Idempotent — safe to re-run against the same throwaway DB.

1. Default (`isDefault=true`) "Welcome" group — required before any sign-up,
   since better-auth's user-create hook auto-joins new users into it.
2. Three users via `auth.api.signUpEmail` + a `user.role` update:
   `e2e-teacher@concerto.test`, `e2e-student@concerto.test`,
   `e2e-admin@concerto.test` (all password `E2eTest1234!`).
3. A non-default "E2E Test Group" with `groupMember` rows: teacher as
   `teacher`, student as `student`.
4. An "E2E Test Meeting" in that group (`accessPolicy: "signed_in"`,
   `entryPolicy: "anytime"`, `rtkMeetingId: null` — created lazily on first
   join, which is stubbed anyway).
5. One `audio` row, `status: "ready"`, a fake `r2Key` — exercises the
   playback-metadata code path without needing a real R2 object (see the
   `getPresignedGetUrl` stub above).

## `storageState` / auth

`global-setup.ts` calls `POST /api/auth/sign-in/email` for the seeded
teacher via Playwright's `request` API context (no browser needed), then
`apiContext.storageState({ path })` to persist cookies. `playwright.config.ts`
sets that path as the default `use.storageState`, so every test starts
already authenticated as the teacher unless it overrides `storageState`
itself (e.g. a future logged-out/register test would pass
`{ storageState: undefined }`).

## What's stubbed vs. testable today

No `data-testid` attributes exist anywhere in the app yet — selectors for
any real test will need `id`/`name` attributes (login/register forms
already have these) or translated text until that's added.

**Testable without RTK/R2** (real tests, not yet written): auth
(login/register/logout/redirects), the dashboard shell and its tabs, the
Audio tab's list/playback-metadata for the seeded `ready` row, meetings
list/create (creation doesn't call RTK), and the pre-join phases of
`/meet/[key]` (name-entry / waiting / error — anything before
`phase: "room"`).

**NOT testable without a real or a much larger mocked RTK client**: actually
reaching `phase: "room"` / `<VideoRoom>`, and the in-meeting recording flow
(record → tus upload → finalize). The RTK **client SDK** (`@cloudflare/realtimekit-react`)
runs in the browser and talks to Cloudflare's edge directly — this harness
only stubs the **server-side** `lib/realtimekit.ts` calls, so a client that
receives `token: "e2e-fake-rtk-token"` still can't establish a real RTK
session. Mocking that would need a much larger seam (a fake RTK client
behind a module alias) — explicitly out of scope for this harness.

## Deviations / follow-ups

- No `data-testid`s yet — add them alongside the first real feature test.
- `getPresignedGetUrl`'s stub URL isn't actually servable — add a tiny
  `app/api/e2e-stub-s3/...` route (or use `page.route(...)` interception in
  the test itself) when a real audio-playback test needs it.
- The dummy test in `e2e/smoke.spec.ts` only proves boot + reachability, by
  design — see the top of this file.
