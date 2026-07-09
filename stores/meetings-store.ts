import { create } from "zustand";
import { type MeetingPatchData, meetingsApi } from "@/lib/api-client";
import { logger } from "@/lib/logger";
import type { Meeting } from "@/types/meeting";

interface MeetingsState {
  meetings: Meeting[];
  isLoading: boolean;
  fetchMeetings: (groupId: string) => Promise<void>;
  addMeeting: (meeting: Meeting) => void;
  patchMeeting: (id: string, data: MeetingPatchData) => Promise<Meeting>;
  /** Upserts an already-fetched/patched meeting into local state without hitting the API —
   *  for callers (e.g. the edit modal) that PATCH via meetingsApi directly and just need the
   *  list to reflect the result. */
  setMeeting: (meeting: Meeting) => void;
  deleteMeeting: (id: string) => Promise<void>;
}

let fetchMeetingsRequestId = 0;

export const useMeetingsStore = create<MeetingsState>((set, get) => ({
  meetings: [],
  isLoading: false,

  fetchMeetings: async (groupId: string) => {
    const requestId = ++fetchMeetingsRequestId;
    set({ isLoading: true });
    try {
      const meetings = await meetingsApi.list(groupId);
      if (requestId === fetchMeetingsRequestId) {
        set({ meetings });
      }
    } catch (error) {
      logger.error("[meetings] fetchMeetings failed", error);
    } finally {
      if (requestId === fetchMeetingsRequestId) set({ isLoading: false });
    }
  },

  // List is served newest-first (desc createdAt), so prepend.
  addMeeting: (meeting: Meeting) => {
    if (get().meetings.some((m) => m.id === meeting.id)) return;
    set({ meetings: [meeting, ...get().meetings] });
  },

  patchMeeting: async (id: string, data: MeetingPatchData) => {
    try {
      const updated = await meetingsApi.patch(id, data);
      set({ meetings: get().meetings.map((m) => (m.id === id ? updated : m)) });
      return updated;
    } catch (error) {
      logger.error("[meetings] patchMeeting failed", error);
      throw error;
    }
  },

  setMeeting: (meeting: Meeting) => {
    const existing = get().meetings.some((m) => m.id === meeting.id);
    set({
      meetings: existing
        ? get().meetings.map((m) => (m.id === meeting.id ? meeting : m))
        : [meeting, ...get().meetings],
    });
  },

  deleteMeeting: async (id: string) => {
    try {
      await meetingsApi.delete(id);
      set({ meetings: get().meetings.filter((m) => m.id !== id) });
    } catch (error) {
      logger.error("[meetings] deleteMeeting failed", error);
      throw error;
    }
  },
}));
