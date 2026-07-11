import { isE2eStubExternals } from "@/lib/e2e-stub";
import type { Role } from "@/types/room";

const CF_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const CF_ACCOUNT_ID =
  process.env.RTK_ACCOUNT_ID ||
  process.env.CLOUDFLARE_ACCOUNT_ID ||
  process.env.R2_ACCOUNT_ID ||
  "";
const RTK_APP_ID = process.env.RTK_APP_ID || process.env.RTK_ORG_ID || "";
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";
const CF_REQUEST_TIMEOUT_MS = 10_000;
const RTK_PAGE_SIZE = 100;

function assertRealtimeKitConfig(): void {
  // E2E harness: every caller of this function short-circuits before
  // touching Cloudflare, so config is irrelevant — never throw here.
  if (isE2eStubExternals()) return;
  if (!CF_ACCOUNT_ID || !RTK_APP_ID || !CF_API_TOKEN) {
    throw new Error(
      "Missing Cloudflare RealtimeKit config (RTK_ACCOUNT_ID/CLOUDFLARE_ACCOUNT_ID, RTK_APP_ID, CLOUDFLARE_API_TOKEN)",
    );
  }
}

// ─── E2E stub state ─────────────────────────────────────────────────────────
// Deterministic fake ids/tokens, shaped exactly like the real return types,
// so callers (app/api/room/join, meeting-room-service, etc.) never see a
// difference beyond the values themselves. No network call is made.
let e2eMeetingCounter = 0;
let e2eParticipantCounter = 0;

async function cfFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const method = options.method || "GET";
  const bodyStr = typeof options.body === "string" ? options.body : "";
  let parsedBody: unknown = bodyStr;
  try {
    parsedBody = bodyStr ? JSON.parse(bodyStr) : undefined;
  } catch {
    parsedBody = bodyStr;
  }
  console.log(`[RTK CF v4] ${method} ${path}`, parsedBody ?? "");

  const timeoutSignal = AbortSignal.timeout(CF_REQUEST_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let res: Response;
  try {
    res = await fetch(`${CF_API_BASE_URL}${path}`, {
      ...options,
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${CF_API_TOKEN}`,
        ...options.headers,
      },
    });
  } catch (error) {
    if (timeoutSignal.aborted) {
      throw new Error(
        `Cloudflare API ${method} ${path} timed out after ${CF_REQUEST_TIMEOUT_MS}ms`,
        { cause: error },
      );
    }
    throw error;
  }
  const raw = await res.text().catch(() => "");
  console.log(
    `[RTK CF v4] ${method} ${path} → ${res.status} ${res.statusText}`,
    raw.slice(0, 1000),
  );

  let parsed: unknown = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const message =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error?: { message?: unknown } }).error?.message === "string"
        ? (parsed as { error: { message: string } }).error.message
        : raw || "Unknown Cloudflare API error";
    throw new Error(`Cloudflare API ${method} ${path} failed (${res.status}): ${message}`);
  }

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "success" in parsed &&
    (parsed as { success?: boolean }).success === false
  ) {
    const message =
      "error" in parsed &&
      typeof (parsed as { error?: { message?: unknown } }).error?.message === "string"
        ? (parsed as { error: { message: string } }).error.message
        : "Cloudflare API responded success=false";
    throw new Error(`Cloudflare API ${method} ${path} rejected request: ${message}`);
  }

  // Keep the same return type for callers that need Response semantics.
  return new Response(raw, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

async function rtkFetch(path: string, options: RequestInit = {}): Promise<Response> {
  assertRealtimeKitConfig();
  return cfFetch(`/accounts/${CF_ACCOUNT_ID}/realtime/kit/${RTK_APP_ID}${path}`, options);
}

export async function createMeeting(): Promise<string> {
  if (isE2eStubExternals()) {
    e2eMeetingCounter += 1;
    const id = `e2e-rtk-${e2eMeetingCounter}`;
    console.log(`[e2e-stub] realtimekit.createMeeting() → ${id} (no network call)`);
    return id;
  }
  const res = await rtkFetch("/meetings", { method: "POST", body: JSON.stringify({}) });
  const data = await res.json();
  return data.data.id;
}

export async function addParticipant(
  meetingId: string,
  name: string,
  presetName: string,
  customParticipantId: string,
): Promise<{ id: string; token: string }> {
  if (isE2eStubExternals()) {
    e2eParticipantCounter += 1;
    const id = `e2e-rtk-participant-${e2eParticipantCounter}`;
    console.log(
      `[e2e-stub] realtimekit.addParticipant(${meetingId}, ${name}, ${presetName}) → ${id} (no network call)`,
    );
    return { id, token: "e2e-fake-rtk-token" };
  }
  const res = await rtkFetch(`/meetings/${meetingId}/participants`, {
    method: "POST",
    body: JSON.stringify({
      name,
      preset_name: presetName,
      custom_participant_id: customParticipantId,
    }),
  });
  const data = await res.json();
  return { id: data.data.id, token: data.data.token };
}

export async function removeParticipant(meetingId: string, participantId: string): Promise<void> {
  if (isE2eStubExternals()) {
    console.log(`[e2e-stub] realtimekit.removeParticipant(${meetingId}, ${participantId}) — no-op`);
    return;
  }
  await rtkFetch(`/meetings/${meetingId}/participants/${participantId}`, {
    method: "DELETE",
  });
}

export async function updateParticipantPreset(
  meetingId: string,
  participantId: string,
  presetName: string,
): Promise<void> {
  if (isE2eStubExternals()) {
    console.log(
      `[e2e-stub] realtimekit.updateParticipantPreset(${meetingId}, ${participantId}, ${presetName}) — no-op`,
    );
    return;
  }
  await rtkFetch(`/meetings/${meetingId}/participants/${participantId}`, {
    method: "PATCH",
    body: JSON.stringify({ preset_name: presetName }),
  });
}

export async function listParticipants(
  meetingId: string,
): Promise<
  Array<{ id: string; name: string; preset_name: string; custom_participant_id?: string }>
> {
  if (isE2eStubExternals()) {
    return [];
  }
  return listAllPages(`/meetings/${meetingId}/participants`);
}

export async function kickActiveSessionParticipants(params: {
  meetingId: string;
  participantIds?: string[];
}): Promise<void> {
  assertRealtimeKitConfig();
  const { meetingId, participantIds = [] } = params;
  if (participantIds.length === 0) {
    return;
  }
  if (isE2eStubExternals()) {
    console.log(
      `[e2e-stub] realtimekit.kickActiveSessionParticipants(${meetingId}, [${participantIds.join(", ")}]) — no-op`,
    );
    return;
  }
  await cfFetch(
    `/accounts/${CF_ACCOUNT_ID}/realtime/kit/${RTK_APP_ID}/meetings/${meetingId}/active-session/kick`,
    {
      method: "POST",
      body: JSON.stringify({ participant_ids: participantIds }),
    },
  );
}

export async function kickAllActiveSessionParticipants(meetingId: string): Promise<void> {
  assertRealtimeKitConfig();
  if (isE2eStubExternals()) {
    console.log(`[e2e-stub] realtimekit.kickAllActiveSessionParticipants(${meetingId}) — no-op`);
    return;
  }
  await cfFetch(
    `/accounts/${CF_ACCOUNT_ID}/realtime/kit/${RTK_APP_ID}/meetings/${meetingId}/active-session/kick-all`,
    {
      method: "POST",
    },
  );
}

export function roleToPreset(role: Role): string {
  switch (role) {
    case "teacher":
      return "group_call_host";
    default:
      return "group_call_participant";
  }
}

export interface RtkRecording {
  id: string;
  meeting_id: string;
  download_url: string;
  file_size: number;
  output_file_name: string;
  stopped_time: string;
  recording_duration: number;
}

export async function listRecordings(): Promise<RtkRecording[]> {
  if (isE2eStubExternals()) {
    return [];
  }
  return listAllPages("/recordings");
}

interface RtkPagedResponse<T> {
  data?: T[];
  paging?: { end_offset?: number; total_count?: number };
}

async function listAllPages<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  for (let pageNo = 1; ; pageNo += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const res = await rtkFetch(
      `${path}${separator}page_no=${pageNo}&per_page=${RTK_PAGE_SIZE}`,
    );
    const page = (await res.json()) as RtkPagedResponse<T>;
    const pageItems = Array.isArray(page.data) ? page.data : [];
    items.push(...pageItems);

    const endOffset = page.paging?.end_offset;
    const totalCount = page.paging?.total_count;
    if (
      pageItems.length === 0 ||
      (typeof endOffset === "number" &&
        typeof totalCount === "number" &&
        endOffset >= totalCount) ||
      (endOffset === undefined && pageItems.length < RTK_PAGE_SIZE)
    ) {
      return items;
    }
  }
}
