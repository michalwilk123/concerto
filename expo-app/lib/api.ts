import { BASE_URL, resolveApiUrl } from "@/lib/base-url";
import type {
  AudioRecording,
  CalendarOccurrence,
  ChatMessage,
  FileWithUrl,
  FolderDoc,
  Group,
  Meeting,
  MobileMeetingJoinResponse,
  StatusPollResponse,
} from "@/lib/types";
import { useAuthStore } from "@/stores/auth-store";

export { BASE_URL, resolveApiUrl };

function describeNetworkError(error: unknown, url: string) {
  const message = error instanceof Error ? error.message : String(error);
  return `Network request failed for ${url}. BASE_URL=${BASE_URL}. Original error: ${message}`;
}

export async function fetchWithAuth(path: string, options: RequestInit = {}): Promise<Response> {
  const token = useAuthStore.getState().token;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const url = `${BASE_URL}${path}`;

  try {
    return await fetch(url, {
      ...options,
      headers,
    });
  } catch (error) {
    console.error("[expo api] fetch failed", {
      url,
      method: options.method ?? "GET",
      baseUrl: BASE_URL,
      error,
    });
    throw new Error(describeNetworkError(error, url));
  }
}

/** Thrown by apiFetch on a non-2xx response. `body` is the parsed JSON error
 *  payload (when present) so callers that need to branch on a structured
 *  error — e.g. the meeting join endpoint's 410 `{status:"meeting_ended"}` —
 *  don't have to parse the message string. */
export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetchWithAuth(path, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message =
      typeof body?.message === "string"
        ? body.message
        : typeof body?.error === "string"
          ? body.error
          : `Request failed: ${res.status}`;
    console.error("[expo api] request failed", {
      path,
      status: res.status,
      body,
    });
    throw new ApiError(`${message} (${res.status})`, res.status, body);
  }
  return res.json();
}

export const groupsApi = {
  list: () => apiFetch<Group[]>("/api/groups"),
};

export const filesApi = {
  listFiles: (groupId: string, folderId?: string | null) => {
    const params = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
    return apiFetch<FileWithUrl[]>(`/api/mobile/groups/${groupId}/files${params}`).then((files) =>
      files.map((file) => ({ ...file, url: resolveApiUrl(file.url) })),
    );
  },
  listFolders: (groupId: string, parentId?: string | null) => {
    const params = parentId ? `?parentId=${encodeURIComponent(parentId)}` : "";
    return apiFetch<FolderDoc[]>(`/api/mobile/groups/${groupId}/folders${params}`);
  },
  downloadUrl: (fileId: string) => resolveApiUrl(`/api/files?id=${encodeURIComponent(fileId)}`),
};

export const meetingsApi = {
  list: (groupId: string) => apiFetch<Meeting[]>(`/api/meetings?groupId=${groupId}`),
  join: (meetingId: string, participantName: string) =>
    apiFetch<MobileMeetingJoinResponse>(`/api/mobile/meetings/${meetingId}/join`, {
      method: "POST",
      body: JSON.stringify({ participantName }),
    }),
  pollStatus: (meetingId: string, participantId: string) =>
    apiFetch<StatusPollResponse>(`/api/mobile/meetings/${meetingId}/status`, {
      method: "POST",
      body: JSON.stringify({ participantId }),
    }),
  chatHistory: (meetingId: string) =>
    apiFetch<ChatMessage[]>(`/api/mobile/meetings/${meetingId}/chat`),
  sendChat: (meetingId: string, content: string) =>
    apiFetch<ChatMessage>(`/api/mobile/meetings/${meetingId}/chat`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  toggleReaction: (messageId: string, emoji: string) =>
    apiFetch<{ reactions: ChatMessage["reactions"] }>(`/api/mobile/chat/reactions`, {
      method: "POST",
      body: JSON.stringify({ messageId, emoji }),
    }),
  meetingFiles: (meetingId: string, folderId?: string | null) => {
    const params = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
    return apiFetch<FileWithUrl[]>(`/api/mobile/meetings/${meetingId}/files${params}`).then(
      (files) => files.map((file) => ({ ...file, url: resolveApiUrl(file.url) })),
    );
  },
};

export const audioApi = {
  /** GET /api/audio?groupId= — a group's recordings, newest-first server-side
   *  (the audio screen re-sorts defensively; see app/api/audio/route.ts). */
  list: (groupId: string) =>
    apiFetch<{ recordings: AudioRecording[] }>(`/api/audio?groupId=${groupId}`).then(
      (r) => r.recordings,
    ),
  /** GET /api/audio/<id>/url — short-lived presigned R2 GET URL (no auth
   *  header needed to fetch the URL itself once issued). `download` adds the
   *  content-disposition variant. */
  getUrl: (id: string, download = false) =>
    apiFetch<{ url: string; expiresAt: string }>(
      `/api/audio/${encodeURIComponent(id)}/url${download ? "?download=1" : ""}`,
    ),
};

export const calendarApi = {
  /** GET /api/calendar?groupId=&from=&to= — read-only, expanded occurrences
   *  sorted by start (see app/api/calendar/route.ts on the web side). */
  fetchFeed: (groupId: string, from: Date, to: Date) => {
    const params = new URLSearchParams({
      groupId,
      from: from.toISOString(),
      to: to.toISOString(),
    });
    return apiFetch<CalendarOccurrence[]>(`/api/calendar?${params.toString()}`);
  },
};
