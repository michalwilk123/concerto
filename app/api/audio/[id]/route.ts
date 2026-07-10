import { type NextRequest, NextResponse } from "next/server";
import { requireAuth, requireGroupTeacher } from "@/lib/auth-helpers";
import { deleteAudio, getAudioById } from "@/lib/services/audio-service";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { error: authError, session } = await requireAuth();
  if (authError) return authError;

  const { id } = await params;

  const row = await getAudioById(id);
  if (!row) {
    return NextResponse.json({ error: "Recording not found" }, { status: 404 });
  }

  const { error } = await requireGroupTeacher(row.groupId, session);
  if (error) return error;

  if (row.status === "recording" || row.status === "processing") {
    return NextResponse.json(
      { error: "A recording cannot be deleted while it is active or finalizing" },
      { status: 409 },
    );
  }

  await deleteAudio(row);

  return NextResponse.json({ success: true });
}
