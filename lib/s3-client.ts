import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable as NodeReadable, type Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isE2eStubExternals } from "@/lib/e2e-stub";

// ─── E2E stub seam ───────────────────────────────────────────────────────────
// When E2E_STUB_EXTERNALS is on AND no real S3_ENDPOINT is configured, every
// exported function below short-circuits to an in-memory fake store instead
// of calling R2/S3 — so file upload/download/audio-url code paths succeed
// with zero credentials. Set S3_ENDPOINT (e.g. pointing at a local MinIO) to
// defer to the real client instead — see e2e/README.md.
function shouldStubS3(): boolean {
  return isE2eStubExternals() && !process.env.S3_ENDPOINT;
}

interface FakeObject {
  // Either the bytes themselves, or a path to read them from lazily (used by
  // uploadLargeObject so we never buffer a multi-GB recording in memory).
  buffer?: Buffer;
  filePath?: string;
  size: number;
  contentType?: string;
  lastModified: Date;
}

const fakeStore = new Map<string, FakeObject>();

let _client: S3Client | null = null;

function client(): S3Client {
  if (!_client) {
    _client = new S3Client({
      region: process.env.S3_REGION ?? "auto",
      endpoint: process.env.S3_ENDPOINT,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
      },
      forcePathStyle: true,
    });
  }
  return _client;
}

function bucket(): string {
  return process.env.S3_BUCKET_NAME ?? "concerto-files";
}

export async function putObject(key: string, body: Buffer | Uint8Array, contentType?: string) {
  if (shouldStubS3()) {
    fakeStore.set(key, {
      buffer: Buffer.from(body),
      size: body.byteLength,
      contentType,
      lastModified: new Date(),
    });
    console.log(`[e2e-stub] s3-client.putObject(${key}) — stored in memory, no R2 call`);
    return;
  }
  await client().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function uploadStreamObject(key: string, body: Readable, contentType: string) {
  if (shouldStubS3()) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    const buffer = Buffer.concat(chunks);
    fakeStore.set(key, {
      buffer,
      size: buffer.byteLength,
      contentType,
      lastModified: new Date(),
    });
    console.log(`[e2e-stub] s3-client.uploadStreamObject(${key}) — stored in memory, no R2 call`);
    return;
  }

  const upload = new Upload({
    client: client(),
    queueSize: 4,
    partSize: 8 * 1024 * 1024,
    params: {
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    },
  });
  await upload.done();
}

export interface ObjectStream {
  body: ReadableStream<Uint8Array>;
  contentLength: number;
  contentRange?: string;
  contentType?: string;
}

export async function getObjectStream(key: string, range?: string): Promise<ObjectStream> {
  if (shouldStubS3()) {
    const obj = fakeStore.get(key);
    if (!obj) throw new Error(`[e2e-stub] s3-client.getObject(${key}): no such fake object`);
    let body: Readable;
    if (obj.buffer) body = NodeReadable.from(obj.buffer);
    else if (obj.filePath) body = createReadStream(obj.filePath);
    else throw new Error(`[e2e-stub] s3-client.getObject(${key}): object has no body`);
    return {
      body: NodeReadable.toWeb(body) as ReadableStream<Uint8Array>,
      contentLength: obj.size,
      contentType: obj.contentType,
    };
  }
  const res = await client().send(
    new GetObjectCommand({ Bucket: bucket(), Key: key, Range: range }),
  );
  if (!res.Body) throw new Error(`S3 returned an empty body for ${key}`);
  return {
    body: res.Body.transformToWebStream(),
    contentLength: res.ContentLength ?? 0,
    contentRange: res.ContentRange,
    contentType: res.ContentType,
  };
}

// Streams a (potentially multi-GB) file from disk to R2 via multipart upload
// — never buffers the whole file in memory. Used for finalized meeting audio
// recordings, which can be up to ~2h of WebM/Opus.
export async function uploadLargeObject(
  key: string,
  filePath: string,
  contentType: string,
): Promise<{ size: number }> {
  const { size } = await stat(filePath);
  if (shouldStubS3()) {
    fakeStore.set(key, { filePath, size, contentType, lastModified: new Date() });
    console.log(`[e2e-stub] s3-client.uploadLargeObject(${key}) — recorded local path, no R2 call`);
    return { size };
  }
  const upload = new Upload({
    client: client(),
    queueSize: 4,
    partSize: 8 * 1024 * 1024, // 8 MiB parts — above R2/S3's 5 MiB multipart minimum
    params: {
      Bucket: bucket(),
      Key: key,
      Body: createReadStream(filePath),
      ContentType: contentType,
    },
  });
  await upload.done();
  return { size };
}

export async function deleteObject(key: string) {
  if (shouldStubS3()) {
    fakeStore.delete(key);
    console.log(`[e2e-stub] s3-client.deleteObject(${key}) — no R2 call`);
    return;
  }
  await client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

export async function deleteObjects(keys: string[]) {
  if (keys.length === 0) return;
  if (shouldStubS3()) {
    for (const key of keys) fakeStore.delete(key);
    console.log(`[e2e-stub] s3-client.deleteObjects(${keys.length} key(s)) — no R2 call`);
    return;
  }
  // S3 batch delete supports max 1000 keys per request
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const result = await client().send(
      new DeleteObjectsCommand({
        Bucket: bucket(),
        Delete: { Objects: batch.map((Key) => ({ Key })) },
      }),
    );
    if (result.Errors?.length) {
      const failedKeys = result.Errors.map((error) => error.Key ?? "unknown").join(", ");
      throw new Error(`R2 failed to delete ${result.Errors.length} object(s): ${failedKeys}`);
    }
  }
}

export async function headObject(
  key: string,
): Promise<{ size: number; lastModified: Date } | null> {
  if (shouldStubS3()) {
    const obj = fakeStore.get(key);
    return obj ? { size: obj.size, lastModified: obj.lastModified } : null;
  }
  try {
    const res = await client().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return {
      size: res.ContentLength ?? 0,
      lastModified: res.LastModified ?? new Date(),
    };
  } catch (err: unknown) {
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name: string }).name === "NotFound"
    )
      return null;
    // R2 may return 404 as a generic error
    if (err && typeof err === "object" && "$metadata" in err) {
      const meta = (err as { $metadata: { httpStatusCode?: number } }).$metadata;
      if (meta.httpStatusCode === 404) return null;
    }
    throw err;
  }
}

export async function objectExists(key: string): Promise<boolean> {
  return (await headObject(key)) !== null;
}

export interface S3Object {
  key: string;
  size: number;
  lastModified: Date;
}

export async function listObjects(prefix: string, delimiter?: string): Promise<S3Object[]> {
  if (shouldStubS3()) {
    // Delimiter-based "directory" grouping isn't emulated — fine for the
    // harness's flat fake store; real hierarchical listing is real-S3-only.
    return [...fakeStore.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, obj]) => ({ key, size: obj.size, lastModified: obj.lastModified }));
  }
  const results: S3Object[] = [];
  let continuationToken: string | undefined;

  do {
    const res = await client().send(
      new ListObjectsV2Command({
        Bucket: bucket(),
        Prefix: prefix,
        Delimiter: delimiter,
        ContinuationToken: continuationToken,
      }),
    );
    for (const obj of res.Contents ?? []) {
      if (obj.Key) {
        results.push({
          key: obj.Key,
          size: obj.Size ?? 0,
          lastModified: obj.LastModified ?? new Date(),
        });
      }
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  return results;
}

export async function copyObject(srcKey: string, destKey: string) {
  if (shouldStubS3()) {
    const obj = fakeStore.get(srcKey);
    if (!obj) throw new Error(`[e2e-stub] s3-client.copyObject(${srcKey}): no such fake object`);
    fakeStore.set(destKey, { ...obj, lastModified: new Date() });
    console.log(`[e2e-stub] s3-client.copyObject(${srcKey} → ${destKey}) — no R2 call`);
    return;
  }
  await client().send(
    new CopyObjectCommand({
      Bucket: bucket(),
      CopySource: `${bucket()}/${srcKey}`,
      Key: destKey,
    }),
  );
}

// Builds a Content-Disposition value safe for header injection: a quote-free
// ASCII fallback (for older clients) plus an RFC 5987 filename* (for the rest).
function contentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export async function getPresignedGetUrl(
  key: string,
  opts?: { expiresInSeconds?: number; downloadFileName?: string },
): Promise<string> {
  if (shouldStubS3()) {
    // Deterministic local placeholder — no real R2 URL is generated, and
    // nothing serves this path yet. Good enough for endpoints that just need
    // to return *some* URL string without erroring; wiring a route to
    // actually serve stubbed bytes is real-e2e-test follow-up work (see
    // e2e/README.md).
    const params = new URLSearchParams({ key });
    if (opts?.downloadFileName) params.set("filename", opts.downloadFileName);
    return `http://127.0.0.1:${process.env.PORT || 3100}/e2e-stub-s3/object?${params.toString()}`;
  }
  const command = new GetObjectCommand({
    Bucket: bucket(),
    Key: key,
    ResponseContentDisposition: opts?.downloadFileName
      ? contentDisposition(opts.downloadFileName)
      : undefined,
  });
  return getSignedUrl(client(), command, {
    expiresIn: opts?.expiresInSeconds ?? 600,
  });
}
