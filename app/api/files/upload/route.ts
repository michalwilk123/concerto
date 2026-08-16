import { type NextRequest, NextResponse } from "next/server";
import { requireGroupUploadAccess } from "@/lib/auth-helpers";
import { uploadGroupFile } from "@/lib/services/file-service";

export async function POST(req: NextRequest) {
  const groupId = req.nextUrl.searchParams.get("groupId");
  const filename = req.nextUrl.searchParams.get("filename");
  const folderId = req.nextUrl.searchParams.get("folderId");

  if (!groupId) return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  if (!filename) return NextResponse.json({ error: "filename is required" }, { status: 400 });
  if (!req.body) return NextResponse.json({ error: "No file provided" }, { status: 400 });

  const { error, session } = await requireGroupUploadAccess(groupId);
  if (error) return error;

  try {
    const contentLength = req.headers.get("content-length");
    const fileDoc = await uploadGroupFile({
      body: req.body,
      filename,
      size: contentLength ? Number(contentLength) : undefined,
      groupId,
      folderId,
      uploadedById: session!.user.id,
    });
    return NextResponse.json(fileDoc);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Upload failed" },
      { status: 400 },
    );
  }
}
