/**
 * Pure magic-byte sniffing for upload validation.
 *
 * The browser-supplied Content-Type is advisory only (spec M2): a file named
 * .pdf with non-PDF bytes must be rejected on its actual content, read from
 * the stored object — never from request headers.
 */

export type AllowedMime = "application/pdf" | "image/png" | "image/jpeg";

export const ALLOWED_MIMES: readonly AllowedMime[] = [
  "application/pdf",
  "image/png",
  "image/jpeg",
];

export function isMimeAllowed(mime: string): mime is AllowedMime {
  return (ALLOWED_MIMES as readonly string[]).includes(mime);
}

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function isSizeAllowed(sizeBytes: number): boolean {
  return Number.isInteger(sizeBytes) && sizeBytes > 0 && sizeBytes <= MAX_UPLOAD_BYTES;
}

/** Identify a file's true type from its leading bytes. Null = not allowed. */
export function sniffMime(bytes: Uint8Array): AllowedMime | null {
  if (matches(bytes, [0x25, 0x50, 0x44, 0x46])) return "application/pdf"; // %PDF
  if (matches(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (matches(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  return null;
}

function matches(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((b, i) => bytes[i] === b);
}
