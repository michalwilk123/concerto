import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DataStore, Server as TusServer } from "@tus/server";
import { audioUploadLocationOptions } from "./tus-server-config.mjs";

test("audio upload creation returns a same-origin relative Location behind an HTTPS proxy", async () => {
  const datastore = new DataStore();
  datastore.extensions = ["creation-defer-length"];
  const server = new TusServer({
    path: "/api/audio-upload",
    datastore,
    ...audioUploadLocationOptions,
  });
  const request = new Request("http://app:3000/api/audio-upload", {
    method: "POST",
    headers: {
      Host: "concerto.micwilk.com",
      Origin: "https://concerto.micwilk.com",
      "Tus-Resumable": "1.0.0",
      "Upload-Defer-Length": "1",
    },
  });

  const response = await server.handleWeb(request);

  assert.equal(response.status, 201);
  assert.match(response.headers.get("Location") ?? "", /^\/api\/audio-upload\/[a-f0-9]+$/);
});

test("production runner image includes the tus server config imported by server.mjs", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  assert.match(
    dockerfile,
    /COPY --from=builder \/app\/lib\/audio-recorder\/tus-server-config\.mjs \.\/lib\/audio-recorder\/tus-server-config\.mjs/,
  );
});
