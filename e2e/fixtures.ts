// Single source of truth for the E2E harness's fixed seed data — imported by
// both db/e2e-seed.ts (which writes it) and e2e/global-setup.ts / test files
// (which read it, e.g. to sign in or to look up the seeded meeting). Kept
// separate from db/e2e-seed.ts itself so importing these constants never
// re-triggers that script's top-level `main()` side effect.
//
// Fixed, publicly-known values for a throwaway database that only ever
// exists inside the e2e harness — never reuse these against a real
// dev/prod database.
export const E2E_PASSWORD = "E2eTest1234!";
export const E2E_TEACHER_EMAIL = "e2e-teacher@concerto.test";
export const E2E_STUDENT_EMAIL = "e2e-student@concerto.test";
export const E2E_ADMIN_EMAIL = "e2e-admin@concerto.test";
export const E2E_TEST_GROUP_NAME = "E2E Test Group";
export const E2E_MEETING_NAME = "E2E Test Meeting";
