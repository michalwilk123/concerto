import { type NextRequest, NextResponse } from "next/server";
import { requireGroupMember, requireGroupUploadAccess } from "@/lib/auth-helpers";
import { listGroupFiles, uploadGroupFile } from "@/lib/services/file-service";
import { getSessionFromRequest } from "../../../auth";

export async function GET(req: NextRequest, { params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = await params;
  const session = await getSessionFromRequest(req);
  const { error } = await requireGroupMember(groupId, session);
  if (error) return error;

  const folderId = req.nextUrl.searchParams.get("folderId") || null;
  const files = await listGroupFiles({ groupId, folderId });
  return NextResponse.json(files);
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = await params;
  const session = await getSessionFromRequest(req);
  const { error, session: validated } = await requireGroupUploadAccess(groupId, session);
  if (error) return error;

  const filename = req.nextUrl.searchParams.get("filename");
  if (!filename) {
    return NextResponse.json({ error: "filename is required" }, { status: 400 });
  }
  if (!req.body) {
    return NextResponse.json({ error: "File is required" }, { status: 400 });
  }

  const folderId = req.nextUrl.searchParams.get("folderId");

  try {
    const contentLength = req.headers.get("content-length");
    const result = await uploadGroupFile({
      body: req.body,
      filename,
      size: contentLength ? Number(contentLength) : undefined,
      groupId,
      folderId,
      uploadedById: validated.user.id,
    });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
