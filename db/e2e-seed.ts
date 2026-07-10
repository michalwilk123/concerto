import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  E2E_ADMIN_EMAIL,
  E2E_MEETING_NAME,
  E2E_PASSWORD,
  E2E_STUDENT_EMAIL,
  E2E_TEACHER_EMAIL,
  E2E_TEST_GROUP_NAME,
} from "../e2e/fixtures";
import { auth } from "../lib/auth";
import { db } from "./index";
import { audio, group, groupMember, meeting, user } from "./schema";

// Deterministic seed data for the Playwright E2E harness.
//
// Run by e2e/global-setup.ts AFTER `drizzle-kit push --force` has created the
// schema on the throwaway e2e Postgres. Idempotent — safe to re-run against
// the same database (every insert is guarded by a prior existence check).
//
// Fixture values (emails/password/names) live in e2e/fixtures.ts, the single
// source of truth shared with global-setup.ts and any future tests.

// Default ("Welcome") onboarding group — must exist before any signUpEmail
// call, since better-auth's user-create hook (lib/auth.ts's joinDefaultGroup)
// auto-enrolls every new user into it.
async function ensureDefaultGroup(): Promise<string> {
  const [existing] = await db
    .select({ id: group.id })
    .from(group)
    .where(eq(group.isDefault, true))
    .limit(1);
  if (existing) return existing.id;

  const id = nanoid();
  await db.insert(group).values({ id, name: "Welcome", isDefault: true });
  console.log(`[e2e-seed] created default group (id=${id})`);
  return id;
}

async function ensureUser(
  email: string,
  name: string,
  role: "teacher" | "student" | "admin",
): Promise<string> {
  const [existing] = await db.select().from(user).where(eq(user.email, email)).limit(1);
  if (existing) {
    if (existing.role !== role) {
      await db.update(user).set({ role }).where(eq(user.id, existing.id));
    }
    return existing.id;
  }

  const res = await auth.api.signUpEmail({
    body: { email, password: E2E_PASSWORD, name },
  });
  if (!res.user) {
    throw new Error(`[e2e-seed] failed to create user ${email}`);
  }
  // user.role defaults to "student" on sign-up; promote as needed. This is a
  // plain user-table update, separate from the per-group groupMember.role
  // rows added below.
  await db.update(user).set({ role }).where(eq(user.id, res.user.id));
  console.log(`[e2e-seed] created user ${email} (role=${role})`);
  return res.user.id;
}

async function ensureGroup(name: string, isDefault: boolean): Promise<string> {
  const [existing] = await db
    .select({ id: group.id })
    .from(group)
    .where(eq(group.name, name))
    .limit(1);
  if (existing) return existing.id;

  const id = nanoid();
  await db.insert(group).values({ id, name, isDefault });
  console.log(`[e2e-seed] created group "${name}" (id=${id})`);
  return id;
}

async function ensureGroupMember(groupId: string, userId: string, role: string): Promise<void> {
  const [existing] = await db
    .select({ id: groupMember.id })
    .from(groupMember)
    .where(and(eq(groupMember.groupId, groupId), eq(groupMember.userId, userId)))
    .limit(1);
  if (existing) return;
  await db
    .insert(groupMember)
    .values({ id: nanoid(), groupId, userId, role })
    .onConflictDoNothing();
}

async function ensureMeeting(name: string, groupId: string): Promise<string> {
  const [existing] = await db
    .select({ id: meeting.id })
    .from(meeting)
    .where(and(eq(meeting.name, name), eq(meeting.groupId, groupId)))
    .limit(1);
  if (existing) return existing.id;

  const id = nanoid();
  await db.insert(meeting).values({
    id,
    name,
    groupId,
    // rtkMeetingId stays null — the RTK meeting is created lazily on first
    // join (see app/api/room/join/route.ts), which is stubbed under
    // E2E_STUB_EXTERNALS anyway.
    accessPolicy: "signed_in",
    entryPolicy: "anytime",
  });
  console.log(`[e2e-seed] created meeting "${name}" (id=${id})`);
  return id;
}

async function ensureSeededAudio(
  meetingId: string,
  groupId: string,
  startedById: string,
): Promise<void> {
  const [existing] = await db
    .select({ id: audio.id })
    .from(audio)
    .where(eq(audio.meetingId, meetingId))
    .limit(1);
  if (existing) return;

  const startedAt = new Date(Date.now() - 5 * 60_000);
  const endedAt = new Date(Date.now() - 4 * 60_000);
  await db.insert(audio).values({
    id: nanoid(),
    groupId,
    meetingId,
    name: "E2E Seeded Recording",
    startedById,
    startedAt,
    endedAt,
    finalizedAt: endedAt,
    durationSec: 60,
    fileSize: 123_456,
    // Fake key — lib/s3-client.ts is stubbed under E2E_STUB_EXTERNALS, so no
    // real R2 object needs to exist for this row's /api/audio/[id]/url call
    // to succeed (it returns a deterministic placeholder URL instead).
    r2Key: `e2e-seed/${meetingId}/seeded-recording.webm`,
    mimeType: "audio/webm",
    status: "ready",
    partial: false,
  });
  console.log(`[e2e-seed] created ready audio row for meeting ${meetingId}`);
}

async function main() {
  console.log("[e2e-seed] seeding...");

  await ensureDefaultGroup();

  const teacherId = await ensureUser(E2E_TEACHER_EMAIL, "E2E Teacher", "teacher");
  const studentId = await ensureUser(E2E_STUDENT_EMAIL, "E2E Student", "student");
  await ensureUser(E2E_ADMIN_EMAIL, "E2E Admin", "admin");

  const testGroupId = await ensureGroup(E2E_TEST_GROUP_NAME, false);
  await ensureGroupMember(testGroupId, teacherId, "teacher");
  await ensureGroupMember(testGroupId, studentId, "student");

  const meetingId = await ensureMeeting(E2E_MEETING_NAME, testGroupId);
  await ensureSeededAudio(meetingId, testGroupId, teacherId);

  console.log("[e2e-seed] done. Credentials (throwaway e2e DB only):");
  console.log(`  teacher: ${E2E_TEACHER_EMAIL} / ${E2E_PASSWORD}`);
  console.log(`  student: ${E2E_STUDENT_EMAIL} / ${E2E_PASSWORD}`);
  console.log(`  admin:   ${E2E_ADMIN_EMAIL} / ${E2E_PASSWORD}`);
  process.exit(0);
}

main().catch((err) => {
  console.error("[e2e-seed] failed:", err);
  process.exit(1);
});
