/**
 * Document domain logic: the review state machine, upload finalization
 * (object verified + magic bytes checked server-side), and download
 * authorization. All DB access runs inside a firm-scoped RLS transaction —
 * the firm id comes from the authenticated session, never from the request.
 */
import { and, desc, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  documentRequests,
  documents,
  type DocumentStatus,
  documentStatusEvents,
  documentVersions,
} from "../db/schema.ts";
import { sniffMime } from "../storage/magic.ts";
import type { Storage } from "../storage/storage.ts";

/** Legal transitions of the document state machine (spec: State machines). */
const TRANSITIONS: Record<DocumentStatus, readonly DocumentStatus[]> = {
  uploaded: ["pending_review", "rejected"],
  pending_review: ["approved", "rejected"],
  approved: [],
  rejected: ["pending_review"],
};

export class InvalidTransitionError extends Error {}
export class UploadValidationError extends Error {}

/** Presigned download URL TTL — short-lived by design (spec). */
export const DOWNLOAD_URL_TTL_SECONDS = 300;

/** Firm asks a client for a document; appears on the client's checklist. */
export async function createDocumentRequest(
  db: Db,
  firmId: string,
  actorId: string,
  input: { clientId: string; title: string; description: string | null },
): Promise<string> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    await tx.execute(sql`select set_config('app.user_id', ${actorId}, true)`);
    const [row] = await tx.insert(documentRequests).values({
      firmId,
      clientId: input.clientId,
      title: input.title,
      description: input.description,
      createdBy: actorId,
    }).returning({ id: documentRequests.id });
    return row.id;
  });
}

export function canTransition(from: DocumentStatus, to: DocumentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Move a document through its state machine inside one transaction. The
 * transition is validated against the CURRENT persisted state (not the
 * caller's belief) and always lands an append-only event row; rejection
 * carries a reason. Returns the new status.
 */
export async function transitionDocument(
  db: Db,
  firmId: string,
  actorId: string,
  documentId: string,
  to: DocumentStatus,
  reason?: string,
): Promise<DocumentStatus> {
  if (to === "rejected" && !reason?.trim()) {
    throw new InvalidTransitionError("a rejection requires a reason");
  }
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    await tx.execute(sql`select set_config('app.user_id', ${actorId}, true)`);

    const [doc] = await tx.select({ status: documents.status }).from(documents).where(
      and(eq(documents.id, documentId), eq(documents.firmId, firmId)),
    ).for("update");
    if (!doc) throw new InvalidTransitionError("document not found");
    if (!canTransition(doc.status, to)) {
      throw new InvalidTransitionError(`illegal transition ${doc.status} -> ${to}`);
    }

    await tx.update(documents)
      .set({ status: to, updatedAt: new Date() })
      .where(and(eq(documents.id, documentId), eq(documents.firmId, firmId)));

    await tx.insert(documentStatusEvents).values({
      firmId,
      documentId,
      fromStatus: doc.status,
      toStatus: to,
      reason: reason ?? null,
      actorId,
    });

    return to;
  });
}

export interface FinalizeUploadInput {
  firmId: string;
  clientId: string;
  requestId: string | null;
  /** Set when resubmitting a rejected document; null creates a new document. */
  documentId: string | null;
  docType: string;
  description: string | null;
  filename: string;
  sizeBytes: number;
  objectKey: string;
  uploadedBy: string;
}

export interface FinalizedUpload {
  documentId: string;
  version: number;
  status: DocumentStatus;
}

/**
 * Record an upload whose bytes are already in the bucket.
 *
 * Order matters: the object must EXIST and its actual bytes must sniff to an
 * allowed type before any metadata row is written — an upload that fails
 * validation leaves no document row at all, so nothing is ever listable or
 * downloadable ("uploads stay private until validation passes"). A matching
 * open request item flips to received in the same transaction.
 */
export async function finalizeUpload(
  db: Db,
  storage: Storage,
  input: FinalizeUploadInput,
): Promise<FinalizedUpload> {
  if (!await storage.objectExists(input.objectKey)) {
    throw new UploadValidationError("uploaded object not found in storage");
  }
  const head = await storage.readHead(input.objectKey, 16);
  const sniffed = sniffMime(head);
  if (sniffed === null) {
    throw new UploadValidationError("file content is not an allowed type (magic-byte check)");
  }

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${input.firmId}, true)`);
    await tx.execute(sql`select set_config('app.user_id', ${input.uploadedBy}, true)`);

    // The request must belong to this firm AND this client — the composite
    // foreign keys make a cross-tenant request_id impossible, but the
    // client binding is a business rule, checked here.
    if (input.requestId !== null) {
      const [request] = await tx.select({
        id: documentRequests.id,
        status: documentRequests.status,
      })
        .from(documentRequests)
        .where(
          and(
            eq(documentRequests.id, input.requestId),
            eq(documentRequests.clientId, input.clientId),
          ),
        );
      if (!request) throw new UploadValidationError("document request not found for this client");
    }

    // Resubmission: an upload for a rejected document appends a NEW version
    // and re-enters the machine at uploaded; nothing is ever overwritten.
    let existing: { id: string; currentVersion: number } | undefined;
    if (input.documentId !== null) {
      [existing] = await tx.select({ id: documents.id, currentVersion: documents.currentVersion })
        .from(documents)
        .where(
          and(
            eq(documents.firmId, input.firmId),
            eq(documents.id, input.documentId),
          ),
        );
      if (!existing) throw new UploadValidationError("document not found for resubmission");
    }

    let documentId: string;
    let version: number;
    let status: DocumentStatus;
    if (existing) {
      documentId = existing.id;
      version = existing.currentVersion + 1;
      status = "uploaded";
      await tx.update(documents)
        .set({ currentVersion: version, status, updatedAt: new Date() })
        .where(and(eq(documents.firmId, input.firmId), eq(documents.id, documentId)));
    } else {
      documentId = crypto.randomUUID();
      version = 1;
      status = "uploaded";
      await tx.insert(documents).values({
        firmId: input.firmId,
        id: documentId,
        clientId: input.clientId,
        requestId: input.requestId,
        docType: input.docType,
        description: input.description,
        status,
        currentVersion: version,
        createdBy: input.uploadedBy,
      });
    }

    await tx.insert(documentVersions).values({
      firmId: input.firmId,
      documentId,
      version,
      objectKey: input.objectKey,
      filename: input.filename,
      mimeType: sniffed,
      sizeBytes: input.sizeBytes,
      uploadedBy: input.uploadedBy,
    });

    await tx.insert(documentStatusEvents).values({
      firmId: input.firmId,
      documentId,
      fromStatus: existing ? "rejected" : null,
      toStatus: "uploaded",
      reason: existing ? "resubmission" : null,
      actorId: input.uploadedBy,
    });

    if (input.requestId !== null) {
      await tx.update(documentRequests)
        .set({ status: "received", updatedAt: new Date() })
        .where(
          and(eq(documentRequests.id, input.requestId), eq(documentRequests.status, "open")),
        );
    }

    return { documentId, version, status };
  });
}

/**
 * Mint a short-lived presigned URL for a version the caller is authorized to
 * read. Authorization IS the DB check: the version row is selected under the
 * firm's RLS context, so a client of another firm — or a staff member of an
 * uninvolved firm — gets zero rows and a 404, never a URL.
 *
 * `disposition` controls the browser behavior: "inline" for in-browser
 * preview (staff reviewing a pending document), "attachment" to force a
 * download. Defaults to "attachment" — the long-standing download behavior.
 */
export async function authorizeDownload(
  db: Db,
  storage: Storage,
  firmId: string,
  userId: string,
  documentId: string,
  version: number | null,
  disposition: "inline" | "attachment" = "attachment",
): Promise<{ url: string; filename: string; mimeType: string } | null> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);

    const rows = await tx.select({
      objectKey: documentVersions.objectKey,
      filename: documentVersions.filename,
      mimeType: documentVersions.mimeType,
      version: documentVersions.version,
    })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, documentId))
      .orderBy(desc(documentVersions.version));

    if (rows.length === 0) return null;
    const chosen = version === null ? rows[0] : rows.find((r) => r.version === version);
    if (!chosen) return null;

    const url = await storage.presignDownload(
      chosen.objectKey,
      DOWNLOAD_URL_TTL_SECONDS,
      disposition,
    );
    return { url, filename: chosen.filename, mimeType: chosen.mimeType };
  });
}
