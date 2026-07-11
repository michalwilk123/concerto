import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { listParticipants, listRecordings } from "./realtimekit";

const originalFetch = globalThis.fetch;
const originalTimeout = AbortSignal.timeout;

afterEach(() => {
  globalThis.fetch = originalFetch;
  AbortSignal.timeout = originalTimeout;
});

test("listParticipants follows Cloudflare paging until end_offset reaches total_count", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input) => {
    urls.push(String(input));
    const page = urls.length;
    return new Response(
      JSON.stringify({
        success: true,
        data: [{ id: `participant-${page}`, name: `Participant ${page}`, preset_name: "student" }],
        paging: { start_offset: page, end_offset: page, total_count: 2 },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const participants = await listParticipants("meeting-1");
  assert.deepEqual(
    participants.map((participant) => participant.id),
    ["participant-1", "participant-2"],
  );
  assert.match(urls[0]!, /page_no=1&per_page=100/);
  assert.match(urls[1]!, /page_no=2&per_page=100/);
});

test("listRecordings supports a final short page when paging metadata is absent", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ data: [{ id: "recording-1", meeting_id: "meeting-1" }] }),
      { status: 200 },
    )) as typeof fetch;

  const recordings = await listRecordings();
  assert.equal(recordings.length, 1);
  assert.equal(recordings[0]?.id, "recording-1");
});

test("provider timeout failures include the method, path, and timeout", async () => {
  AbortSignal.timeout = (() => AbortSignal.abort(new DOMException("timed out", "TimeoutError"))) as
    typeof AbortSignal.timeout;
  globalThis.fetch = (async (_input, init) => {
    throw init?.signal?.reason;
  }) as typeof fetch;

  await assert.rejects(
    () => listParticipants("meeting-timeout"),
    /Cloudflare API GET .*participants.*timed out after 10000ms/,
  );
});
