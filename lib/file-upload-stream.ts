import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export type FileUploadBody = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

export class FileTooLargeError extends Error {
  constructor() {
    super("File too large (max 1GB)");
    this.name = "FileTooLargeError";
  }
}

export function createSizeLimitedStream(
  body: FileUploadBody,
  maxBytes: number,
): { stream: Readable; uploadedBytes: () => number } {
  let uploadedBytes = 0;
  const source =
    "getReader" in body
      ? Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>)
      : Readable.from(body);
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      uploadedBytes += chunk.byteLength;
      callback(uploadedBytes > maxBytes ? new FileTooLargeError() : null, chunk);
    },
  });

  source.on("error", (error) => limiter.destroy(error));
  source.pipe(limiter);

  return { stream: limiter, uploadedBytes: () => uploadedBytes };
}
