import { test } from "bun:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createSizeLimitedStream } from "./file-upload-stream";

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("size-limited stream passes bytes without buffering the whole input", async () => {
  const upload = createSizeLimitedStream(
    Readable.from([Buffer.from("abc"), Buffer.from("def")]),
    6,
  );

  assert.equal((await readAll(upload.stream)).toString(), "abcdef");
  assert.equal(upload.uploadedBytes(), 6);
});

test("size-limited stream rejects as soon as the byte limit is exceeded", async () => {
  const upload = createSizeLimitedStream(
    Readable.from([Buffer.from("abc"), Buffer.from("def")]),
    5,
  );

  await assert.rejects(() => readAll(upload.stream), /File too large \(max 1GB\)/);
});
