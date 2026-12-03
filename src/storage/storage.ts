/**
 * S3-compatible object storage (Cloudflare R2 in production, MinIO in CI).
 *
 * Uploads go client-to-bucket directly via short-lived presigned PUTs — bytes
 * never flow through the app. Downloads are minted only after a DB
 * authorization check (see lib/documents.ts); the object key is generated
 * server-side and namespaced per firm.
 */
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export function storageFromEnv(): StorageConfig {
  return {
    endpoint: Deno.env.get("S3_ENDPOINT") ?? "http://localhost:9000",
    region: Deno.env.get("S3_REGION") ?? "us-east-1",
    accessKeyId: Deno.env.get("S3_ACCESS_KEY_ID") ?? "",
    secretAccessKey: Deno.env.get("S3_SECRET_ACCESS_KEY") ?? "",
    bucket: Deno.env.get("S3_BUCKET") ?? "portal-documents",
  };
}

export interface Storage {
  readonly bucket: string;
  /** Idempotently create the bucket (dev/CI convenience; R2 buckets pre-exist). */
  ensureBucket(): Promise<void>;
  /** Short-lived presigned PUT the client uses to upload bytes directly. */
  presignUpload(objectKey: string, contentType: string, expiresIn: number): Promise<string>;
  /** Short-lived presigned GET for an authorized download. `disposition`
   * controls the browser behavior: "attachment" forces a file download,
   * "inline" allows in-browser preview. */
  presignDownload(
    objectKey: string,
    expiresIn: number,
    disposition?: "inline" | "attachment",
  ): Promise<string>;
  /** Server-side put — used by the HTML form path and tests. */
  putObject(objectKey: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Head the object — proves the upload landed before metadata is recorded. */
  objectExists(objectKey: string): Promise<boolean>;
  /** Read the first bytes of an object for server-side magic-byte validation. */
  readHead(objectKey: string, length: number): Promise<Uint8Array>;
}

export function createStorage(config: StorageConfig): Storage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    // R2/MinIO are path-style; the AWS SDK defaults to virtual-hosted style.
    forcePathStyle: true,
    // SDK v3 speculatively computes a payload checksum and signs it into the
    // presigned PUT. A browser fetch() of the file cannot reproduce that
    // header, so strict S3 implementations (SeaweedFS, R2 production) reject
    // the upload with a Content-Md5/Checksum mismatch. Compute checksums only
    // when the API actually requires them.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  const bucket = config.bucket;

  return {
    bucket,
    ensureBucket: () => ensureBucket(client, bucket),
    presignUpload: (key, contentType, expiresIn) =>
      getSignedUrl(
        client,
        new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
        { expiresIn },
      ),
    presignDownload: (key, expiresIn, disposition) => {
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(disposition
          ? {
            ResponseContentDisposition: disposition === "inline"
              ? "inline"
              : `attachment; filename="${key.split("/").pop() ?? "document"}"`,
          }
          : {}),
      });
      return getSignedUrl(client, command, { expiresIn });
    },
    putObject: (key, bytes, contentType) =>
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
        }),
      ).then(() => undefined),
    objectExists: (key) => headObject(client, bucket, key),
    readHead: (key, length) => getObjectHead(client, bucket, key, length),
  };
}

async function ensureBucket(client: S3Client, bucket: string): Promise<void> {
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (err) {
    // BucketAlreadyOwnedByYou / BucketAlreadyExists: fine. Anything else
    // (credentials, network) must surface — a silent failure here reproduces
    // the "uploads never arrive" class of bug.
    const name = err instanceof Error ? err.name : "";
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
  }
}

async function headObject(client: S3Client, bucket: string, key: string): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    // The SDK models a missing object as an error carrying HTTP 404; anything
    // else (credentials, network) must surface, never read as "absent".
    if (err instanceof Error && (err as { statusCode?: number }).statusCode === 404) {
      return false;
    }
    if (err instanceof Error && err.name === "NotFound") return false;
    throw err;
  }
}

async function getObjectHead(
  client: S3Client,
  bucket: string,
  key: string,
  length: number,
): Promise<Uint8Array> {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${length - 1}` }),
  );
  if (!response.Body) return new Uint8Array(0);
  return await response.Body.transformToByteArray();
}
