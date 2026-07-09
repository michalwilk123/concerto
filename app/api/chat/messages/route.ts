import { desc, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { chatMessage, chatReaction, meeting } from "@/db/schema";
import { getOrRestoreRoom, requireMeetingAssignedAccess } from "@/lib/api-helpers";
import { getSessionOrNull, requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import {
  isChatRateLimited,
  MIN_MESSAGE_INTERVAL_MS,
  recordChatMessage,
} from "@/lib/chat-rate-limit";
import type { ChatMessage, ChatReaction } from "@/types/chat";

const CHAT_NOTIFY_CHANNEL = "chat_messages";
const MAX_CONTENT_LENGTH = 2000;
const DEFAULT_LIMIT = 100;

function toChatMessage(
  message: typeof chatMessage.$inferSelect,
  reactions: ChatReaction[],
): ChatMessage {
  return {
    id: message.id,
    content: message.content,
    senderId: message.senderId,
    senderName: message.senderName,
    groupId: message.groupId,
    meetingId: message.meetingId,
    reactions,
    createdAt: message.createdAt.toISOString(),
  };
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const meetingId = searchParams.get("meetingId");
  const participantName = searchParams.get("participantName");
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  // Look up meeting (for groupId) and session in parallel — independent queries.
  const [[mtg], currentSession] = await Promise.all([
    db
      .select({ groupId: meeting.groupId, accessPolicy: meeting.accessPolicy })
      .from(meeting)
      .where(eq(meeting.id, meetingId))
      .limit(1),
    getSessionOrNull(),
  ]);

  if (!mtg) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const isLinkMeeting = mtg.accessPolicy === "link";
  let userId: string | null = null;

  if (currentSession) {
    if (isLinkMeeting) {
      const { error, session } = await requireAuth(currentSession);
      if (error) return error;
      userId = session.user.id;
    } else {
      const { error, session } = await requireGroupMember(mtg.groupId, currentSession);
      if (error) return error;
      userId = session.user.id;
      const assignedError = await requireMeetingAssignedAccess({
        meetingId,
        groupId: mtg.groupId,
        accessPolicy: mtg.accessPolicy,
        userId: session.user.id,
        userRole: session.user.role,
      });
      if (assignedError) return assignedError;
    }
  } else {
    if (!isLinkMeeting) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }
    if (!participantName) {
      return NextResponse.json(
        { error: "participantName is required for guests" },
        { status: 400 },
      );
    }

    const roomOrError = await getOrRestoreRoom(meetingId);
    if (roomOrError instanceof NextResponse) return roomOrError;
    if (!roomOrError.participants.has(participantName)) {
      return NextResponse.json({ error: "Guest is not in this meeting" }, { status: 403 });
    }
  }

  const rawLimit = Number(searchParams.get("limit") ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
    : DEFAULT_LIMIT;

  const recent = await db
    .select()
    .from(chatMessage)
    .where(eq(chatMessage.meetingId, meetingId))
    .orderBy(desc(chatMessage.createdAt))
    .limit(limit);

  if (recent.length === 0) {
    return NextResponse.json([]);
  }

  const messageIds = recent.map((m) => m.id);
  const allReactions = await db
    .select()
    .from(chatReaction)
    .where(inArray(chatReaction.messageId, messageIds));

  const reactionsByMessage = new Map<string, typeof allReactions>();
  for (const r of allReactions) {
    const list = reactionsByMessage.get(r.messageId) ?? [];
    list.push(r);
    reactionsByMessage.set(r.messageId, list);
  }

  const result = recent.reverse().map((m) => {
    const raw = reactionsByMessage.get(m.id) ?? [];
    const emojiMap = new Map<string, { userNames: string[]; reacted: boolean }>();
    for (const r of raw) {
      const entry = emojiMap.get(r.emoji) ?? { userNames: [], reacted: false };
      entry.userNames.push(r.userName);
      if (r.userId === userId) entry.reacted = true;
      emojiMap.set(r.emoji, entry);
    }
    const reactions: ChatReaction[] = Array.from(emojiMap.entries()).map(
      ([emoji, { userNames, reacted }]) => ({
        emoji,
        count: userNames.length,
        userNames,
        reacted,
      }),
    );
    return toChatMessage(m, reactions);
  });

  return NextResponse.json(result);
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as { content?: unknown; meetingId?: unknown };
  const content = typeof body.content === "string" ? body.content.trim() : "";
  const meetingIdRaw = typeof body.meetingId === "string" ? body.meetingId : "";

  if (!meetingIdRaw) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }
  if (!content) {
    return NextResponse.json({ error: "Message content is required" }, { status: 400 });
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    return NextResponse.json(
      { error: `Message cannot exceed ${MAX_CONTENT_LENGTH} characters` },
      { status: 400 },
    );
  }

  // Look up meeting (for groupId) and session in parallel — independent queries.
  const [[mtg], currentSession] = await Promise.all([
    db
      .select({ groupId: meeting.groupId, accessPolicy: meeting.accessPolicy })
      .from(meeting)
      .where(eq(meeting.id, meetingIdRaw))
      .limit(1),
    getSessionOrNull(),
  ]);

  if (!mtg) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const { error: authError, session: authSession } = await requireAuth(currentSession);
  if (authError) return authError;
  let session = authSession;
  if (mtg.accessPolicy !== "link") {
    const groupMemberResult = await requireGroupMember(mtg.groupId, authSession);
    if (groupMemberResult.error) return groupMemberResult.error;
    session = groupMemberResult.session;
    const assignedError = await requireMeetingAssignedAccess({
      meetingId: meetingIdRaw,
      groupId: mtg.groupId,
      accessPolicy: mtg.accessPolicy,
      userId: session.user.id,
      userRole: session.user.role,
    });
    if (assignedError) return assignedError;
  }

  if (isChatRateLimited(session.user.id, meetingIdRaw, MIN_MESSAGE_INTERVAL_MS)) {
    return NextResponse.json({ error: "You are sending messages too quickly" }, { status: 429 });
  }

  const [inserted] = await db
    .insert(chatMessage)
    .values({
      id: nanoid(),
      content,
      senderId: session?.user.id,
      senderName: session?.user.name,
      groupId: mtg.groupId,
      meetingId: meetingIdRaw,
    })
    .returning();

  recordChatMessage(session.user.id, meetingIdRaw);

  const msg = toChatMessage(inserted, []);
  const payload = JSON.stringify(msg);
  await db.execute(sql`select pg_notify(${CHAT_NOTIFY_CHANNEL}, ${payload})`);

  return NextResponse.json(msg);
}
