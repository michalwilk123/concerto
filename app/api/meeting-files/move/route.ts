import { type NextRequest, NextResponse } from "next/server";
import { requireGroupTeacher } from "@/lib/auth-helpers";
import { moveFileById, parseFileId } from "@/lib/services/file-service";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const fileId: string | undefined = body?.fileId;
  const targetFolderId: string | null = body?.targetFolderId ?? null;

  if (!fileId) return NextResponse.json({ error: "fileId is required" }, { status: 400 });

  const parsed = parseFileId(fileId);
  if (!parsed?.groupId) {
    return NextResponse.json({ error: "Invalid file id" }, { status: 400 });
  }

  const { error } = await requireGroupTeacher(parsed.groupId);
  if (error) return error;

  try {
    const moved = await moveFileById(fileId, targetFolderId);
    return NextResponse.json(moved);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Move failed" },
      { status: 400 },
    );
  }
}
