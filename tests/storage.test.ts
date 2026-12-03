/**
 * Storage round-trip against a REAL S3-compatible endpoint (MinIO in CI,
 * per project convention). The unit suites use the in-memory stand-in; this
 * file proves the production presigning path — signature, headers, bucket —
 * actually works against an S3-compatible service.
 *
 * Skips cleanly when no S3_ENDPOINT is configured (e.g. a local run without
 * MinIO), so `deno task test` stays runnable anywhere.
 */
import { assert, assertEquals } from "@std/assert";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { createStorage } from "../src/storage/storage.ts";

const endpoint = Deno.env.get("S3_ENDPOINT");
const accessKeyId = Deno.env.get("S3_ACCESS_KEY_ID");
const secretAccessKey = Deno.env.get("S3_SECRET_ACCESS_KEY");
const bucket = Deno.env.get("S3_BUCKET") ?? "portal-documents-test";

/** Real endpoint required for this suite; skip otherwise. */
const enabled = Boolean(endpoint && accessKeyId && secretAccessKey);

async function ensureBucket(): Promise<void> {
  assert(endpoint && accessKeyId && secretAccessKey);
  const s3 = new S3Client({
    endpoint,
    region: Deno.env.get("S3_REGION") ?? "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch {
    // BucketAlreadyOwnedByYou and friends: the bucket existing is fine.
  } finally {
    s3.destroy();
  }
}

Deno.test("storage: presigned PUT round-trip against S3-compatible endpoint", async () => {
  if (!enabled) return; // skipped: no S3 endpoint configured

  await ensureBucket();
  const storage = createStorage({
    endpoint: endpoint!,
    region: Deno.env.get("S3_REGION") ?? "us-east-1",
    accessKeyId: accessKeyId!,
    secretAccessKey: secretAccessKey!,
    bucket,
  });

  // Server-generated key, exactly as the upload flow issues it.
  const objectKey = `firms/00000000-0000-0000-0000-000000000000/files/${crypto.randomUUID()}`;
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

  // 1. Presigned PUT: the client uploads directly.
  const uploadUrl = await storage.presignUpload(objectKey, "application/pdf", 300);
  const put = await fetch(uploadUrl, {
    method: "PUT",
    body: bytes,
    headers: { "content-type": "application/pdf" },
  });
  assertEquals(put.status, 200, `presigned PUT failed: ${put.status} ${await put.text()}`);

  // 2. Existence check (the finalize step's first gate).
  assert(await storage.objectExists(objectKey), "object should exist after PUT");
  assertEquals(
    await storage.objectExists(`firms/00000000-0000-0000-0000-000000000000/files/missing`),
    false,
  );

  // 3. Magic-byte read-back (the finalize step's validation input).
  const head = await storage.readHead(objectKey, 8);
  assertEquals(Array.from(head), Array.from(bytes));

  // 4. Presigned GET: the authorized-download redirect target works.
  const downloadUrl = await storage.presignDownload(objectKey, 300);
  const get = await fetch(downloadUrl);
  assertEquals(get.status, 200);
  const body = new Uint8Array(await get.arrayBuffer());
  assertEquals(Array.from(body), Array.from(bytes));
});
