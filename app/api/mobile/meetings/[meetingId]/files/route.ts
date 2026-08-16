import { type NextRequest, NextResponse } from "next/server";
import { requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import { listGroupFiles, uploadGroupFile } from "@/lib/services/file-service";
import {
  getMeetingFolderContext,
  getOrCreateMeetingFolder,
} from "@/lib/services/meeting-files-service";
import { getSessionFromRequest } from "../../../auth";

// Meeting files are now plain group files parented under
// Repertoires/<meeting name> (meeting.filesFolderId, lazily created). Access
// is exactly "member of the meeting's group" — the same as any other file in
// the group's Repertoires tab. The old accessPolicy==='assigned' guard
// (requireMeetingAssignedAccess) is intentionally NOT applied here anymore:
// group-wide file visibility for assigned meetings was an explicit design
// decision, not an oversight. Chat keeps its own assigned-access guard
// unchanged.

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  const { meetingId } = await params;

  const rawSession = await getSessionFromRequest(req);
  const { error: authError, session } = await requireAuth(rawSession);
  if (authError) return authError;

  const context = await getMeetingFolderContext(meetingId);
  if (!context) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const { error } = await requireGroupMember(context.groupId, session);
  if (error) return error;

  const folderId = req.nextUrl.searchParams.get("folderId") || context.folderId;
  if (!folderId) return NextResponse.json([]);

  const files = await listGroupFiles({ groupId: context.groupId, folderId });
  return NextResponse.json(files);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  const { meetingId } = await params;

  const rawSession = await getSessionFromRequest(req);
  const { error: authError, session } = await requireAuth(rawSession);
  if (authError) return authError;

  const context = await getMeetingFolderContext(meetingId);
  if (!context) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const { error } = await requireGroupMember(context.groupId, session);
  if (error) return error;

  const filename = req.nextUrl.searchParams.get("filename");
  if (!filename) {
    return NextResponse.json({ error: "filename is required" }, { status: 400 });
  }
  if (!req.body) {
    return NextResponse.json({ error: "File is required" }, { status: 400 });
  }

  const explicitFolderId = req.nextUrl.searchParams.get("folderId");

  try {
    const contentLength = req.headers.get("content-length");
    const folderId = explicitFolderId ?? (await getOrCreateMeetingFolder(meetingId)).folderId;
    const result = await uploadGroupFile({
      body: req.body,
      filename,
      size: contentLength ? Number(contentLength) : undefined,
      groupId: context.groupId,
      folderId,
      uploadedById: session.user.id,
    });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
