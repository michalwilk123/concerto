import { create } from "zustand";
import { audioApi } from "@/lib/api-client";
import { logger } from "@/lib/logger";
import type { AudioListItem } from "@/types/audio";

interface AudioState {
  recordings: AudioListItem[];
  isLoading: boolean;
  error: string | null;
  fetchAudio: (groupId: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

// Mirrors useMeetingsStore's fetchMeetings guard: an older in-flight fetch
// (e.g. a fast group switch) must never clobber a newer group's result.
let fetchAudioRequestId = 0;

export const useAudioStore = create<AudioState>((set, get) => ({
  recordings: [],
  isLoading: false,
  error: null,

  fetchAudio: async (groupId: string) => {
    const requestId = ++fetchAudioRequestId;
    set({ isLoading: true, error: null });
    try {
      const recordings = await audioApi.list(groupId);
      if (requestId === fetchAudioRequestId) {
        set({ recordings });
      }
    } catch (error) {
      logger.error("[audio] fetchAudio failed", error);
      if (requestId === fetchAudioRequestId) {
        set({
          error: error instanceof Error ? error.message : "Failed to load audio recordings",
          // Clear stale rows so a failed group-switch fetch can't leave the
          // previous group's recordings on screen looking like current data.
          recordings: [],
        });
      }
    } finally {
      if (requestId === fetchAudioRequestId) set({ isLoading: false });
    }
  },

  // Optimistic: drop the row immediately so the UI feels instant, restore it
  // if the request fails (mirrors the file manager store's optimistic delete).
  remove: async (id: string) => {
    const previous = get().recordings;
    set({ recordings: previous.filter((r) => r.id !== id) });
    try {
      await audioApi.delete(id);
    } catch (error) {
      logger.error("[audio] remove failed", error);
      set({ recordings: previous });
      throw error;
    }
  },
}));
