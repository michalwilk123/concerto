import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest } from "@/app/api/mobile/auth";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { determineRole, requireMeetingAssignedAccess } from "@/lib/api-helpers";
import { requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import { createParticipantToken } from "@/lib/participant-token.mjs";
import { rooms } from "@/lib/room-store";

// Lets an already-authenticated caller exchange their session for a signed,
// meeting-scoped participant token (lib/participant-token.mjs) — the
// credential the in-meeting recording GETs (status/list/clip-url, see
// lib/meeting-read-auth.ts) accept via the `x-participant-token` header.
//
// Built for the mobile WebView: app/meet/[key]/page.tsx's mobile-mode hash
// flow gets its auth as hash params (a better-auth session token, plus
// role/groupId) rather than a cookie, so the page itself never holds a
// cookie session and can't rely on getSessionOrNull(). It calls this route
// with `Authorization: Bearer <session token>` instead.
//
// Auth accepts EITHER a normal session cookie OR that Authorization: Bearer
// header — both go through the same `getSessionFromRequest` helper the
// mobile REST routes already use (see
// app/api/mobile/meetings/[meetingId]/join/route.ts). This works because
// `lib/auth.ts` registers better-auth's `bearer()` plugin, which — before
// the session lookup runs — rewrites a valid `Authorization: Bearer <token>`
// header into the same signed session cookie a normal request would carry
// (node_modules/better-auth/dist/plugins/bearer/index.mjs's `before` hook).
// So `auth.api.getSession({ headers })` (what `getSessionFromRequest` calls)
// validates a bearer session token with no reimplementation of better-auth's
// own HMAC/DB session verification needed — unlike server.mjs's
// `verifySessionToken`, which reimplements that check only because it's a
// plain ESM file outside the Next.js/better-auth request pipeline.
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const meetingId =
    body && typeof body === "object" ? (body as Record<string, unknown>).meetingId : undefined;
  if (!meetingId || typeof meetingId !== "string") {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }
  const participantId =
    body && typeof body === "object" ? (body as Record<string, unknown>).participantId : undefined;
  if (!participantId || typeof participantId !== "string") {
    return NextResponse.json({ error: "participantId is required" }, { status: 400 });
  }

  // Optional: the mobile join flow lets the client pick its own display
  // name (app/meet/[key]/page.tsx's participantName state), which is the
  // name the in-memory Room (lib/room-store.ts) actually knows the caller
  // by — it can differ from the account's session.user.name. Defaults to
  // the session name for every other (non-mobile) caller of this route.
  const rawParticipantName =
    body && typeof body === "object"
      ? (body as Record<string, unknown>).participantName
      : undefined;
  if (rawParticipantName !== undefined && typeof rawParticipantName !== "string") {
    return NextResponse.json({ error: "participantName must be a string" }, { status: 400 });
  }

  const rawSession = await getSessionFromRequest(request);
  const { error: authError, session } = await requireAuth(rawSession);
  if (authError) return authError;

  const participantName = rawParticipantName || session.user.name;

  const [meetingRow] = await db
    .select({ groupId: meeting.groupId, accessPolicy: meeting.accessPolicy })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);

  if (!meetingRow) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  // Mirrors lib/meeting-read-auth.ts's session path: 'link' meetings admit
  // any signed-in user; 'signed_in'/'assigned' require group membership,
  // plus the 'assigned' policy's extra per-meeting assignment gate.
  if (meetingRow.accessPolicy !== "link") {
    const { error } = await requireGroupMember(meetingRow.groupId, session);
    if (error) return error;

    const assignedError = await requireMeetingAssignedAccess({
      meetingId,
      groupId: meetingRow.groupId,
      accessPolicy: meetingRow.accessPolicy,
      userId: session.user.id,
      userRole: session.user.role,
    });
    if (assignedError) return assignedError;
  }

  // Impersonation guard: membership/policy authz above only proves the
  // *session* may read this meeting — it says nothing about `participantName`
  // specifically. Without this, any group member could mint a token stamped
  // with an arbitrary display name (e.g. a teacher's), and downstream
  // consumers keyed on participantName (chat attribution, presence lists)
  // would trust it. Require that name to be a currently-live participant in
  // the in-memory Room (lib/room-store.ts) for this exact meeting — the same
  // fail-closed, "rooms.get (not getOrRestoreRoom)" style
  // lib/meeting-read-auth.ts's guest path uses, so a stale/fake name is
  // rejected the same way a stale guest token is. This does not itself widen
  // access: the minted token still only grants read access to in-meeting
  // resources (recording status/list/clip-url) this session could already
  // read via the membership/policy checks above — it just binds the token to
  // a name the caller has proven it currently owns.
  const liveParticipant = rooms.get(meetingId)?.participants.get(participantId);
  if (!liveParticipant || liveParticipant.participantName !== participantName) {
    return NextResponse.json(
      { error: "participantName is not currently present in this meeting" },
      { status: 409 },
    );
  }

  const role = await determineRole(meetingRow.groupId, session.user.id, session.user.role);

  const participantToken = createParticipantToken({
    meetingId,
    participantId,
    participantName,
    role,
    isGuest: false,
    userId: session.user.id,
  });

  return NextResponse.json({ participantToken });
}
