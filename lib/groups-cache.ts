import { groupsApi } from "@/lib/api-client";
import type { Group } from "@/types/group";

// Short-lived memo for the groups list so mount-time consumers (dashboard
// redirect + sidebar) share one request instead of each fetching on mount.
// Not for views that mutate groups — they need post-CRUD freshness.
const TTL_MS = 30_000;

let cached: { at: number; promise: Promise<Group[]> } | null = null;

export function listGroupsCached(): Promise<Group[]> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.promise;
  const promise = groupsApi.list().catch((error) => {
    cached = null;
    throw error;
  });
  cached = { at: Date.now(), promise };
  return promise;
}
