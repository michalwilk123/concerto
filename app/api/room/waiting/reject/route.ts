import { type NextRequest, NextResponse } from "next/server";
import { getOrRestoreRoom } from "@/lib/api-helpers";
import { requireGroupTeacher } from "@/lib/auth-helpers";
import { rooms } from "@/lib/room-store";

export async function POST(request: NextRequest) {
  const body = await request.json();
  const { meetingId, participantId } = body;

  if (!meetingId || !participantId) {
    return NextResponse.json({ error: "meetingId and participantId required" }, { status: 400 });
  }

  const roomOrError = await getOrRestoreRoom(meetingId);
  if (roomOrError instanceof NextResponse) return roomOrError;

  const currentRoom = rooms.get(meetingId) ?? roomOrError;

  const { error } = await requireGroupTeacher(currentRoom.groupId);
  if (error) return error;

  const participantName = currentRoom.waitingRoom.get(participantId)?.participantName ?? participantId;
  currentRoom.waitingRoom.delete(participantId);
  currentRoom.rejectedParticipants.add(participantId);

  console.log(`[waiting/reject] Rejected ${participantName} from meeting ${meetingId}`);
  return NextResponse.json({ success: true });
}
