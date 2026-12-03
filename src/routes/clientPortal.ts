/**
 * Client portal routes: the firm-scoped portal a client lands in after
 * magic-link sign-in, their document-request checklist, the upload flow, and
 * authorized downloads.
 *
 * Firm identity is resolved from the authenticated session's client_access
 * rows — never from a URL parameter. A client of firm A has no firm-B scope,
 * so every firm-B URL renders 404 (acceptance criteria 1 and 4).
 *
 * Uploads are client-direct (spec: "uploads go client-to-R2 directly, never
 * through the app"): the browser asks for a presigned PUT, uploads bytes to
 * the bucket itself, then calls finalize. The app never receives the bytes;
 * it authorizes, generates the object key server-side, and validates the
 * stored object's magic bytes before recording metadata. The JSON endpoints
 * below back that flow; the HTML form drives it with a small inline script.
 */
import { type MiddlewareFn } from "@fresh/core";
import { and, desc, eq } from "drizzle-orm";
import { getSessionUser } from "../auth/session.ts";
import { clientAccess, documentRequests, documents, firms } from "../db/schema.ts";
import { withUserContext } from "../db/tenant.ts";
import { html, json, notFound, page, raw } from "../http/html.ts";
import { authorizeDownload, finalizeUpload, UploadValidationError } from "../lib/documents.ts";
import { isMimeAllowed, isSizeAllowed, MAX_UPLOAD_BYTES } from "../storage/magic.ts";
import { enforceDefaultLimit } from "../lib/ratelimit.ts";

/**
 * Browser upload driver for the form above: the file goes straight from the
 * browser to storage via the short-lived presigned PUT (spec: "uploads go
 * client-to-R2 directly, never through the app"); the app only mints the
 * URL and later records validated metadata. Same JSON endpoints the test
 * suite exercises.
 */
const DIRECT_UPLOAD_SCRIPT = `
document.querySelectorAll("form[data-start]").forEach((form) => {
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const status = form.querySelector(".status");
    const file = form.querySelector('input[type="file"]').files[0];
    try {
      status.textContent = "Requesting a secure upload link\u2026";
      const start = await fetch(form.dataset.start, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: file.name,
          claimedMime: file.type || "",
          sizeBytes: file.size,
        }),
      });
      if (!start.ok) throw new Error((await start.json()).error ?? "Upload failed.");
      const intent = await start.json();
      status.textContent = "Uploading directly to secure storage\u2026";
      const put = await fetch(intent.uploadUrl, { method: "PUT", body: file });
      if (!put.ok) throw new Error("Upload to storage failed \u2014 please retry.");
      status.textContent = "Finishing up\u2026";
      const done = await fetch(form.dataset.complete, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          objectKey: intent.objectKey,
          filename: file.name,
          claimedMime: file.type || "",
          sizeBytes: file.size,
          docType: form.docType.value,
          description: form.description.value,
          requestId: form.requestId.value || null,
        }),
      });
      if (!done.ok) throw new Error((await done.json()).error ?? "Upload failed.");
      location.href = form.dataset.redirect;
    } catch (err) {
      status.textContent = err.message;
    }
  });
});
`;
import type { AppDeps, PortalState } from "../middleware/tenant.ts";
import type { PortalApp } from "../app.ts";

/** Presigned upload URL TTL — short-lived by design (spec). */
const UPLOAD_URL_TTL_SECONDS = 300;

export interface ClientPortalScope {
  firmId: string;
  firmName: string;
  clientId: string;
}

/**
 * Resolve the client's scope in the given firm from their OWN client_access
 * rows. Returns null when the user has no access — the route turns that into
 * a 404 so the URL never becomes an authorization decision.
 */
export async function resolveClientScope(
  deps: AppDeps,
  userId: string,
  firmSlug: string,
): Promise<ClientPortalScope | null> {
  return await withUserContext(deps.db, userId, async (tx) => {
    const [row] = await tx.select({
      firmId: firms.id,
      firmName: firms.name,
      clientId: clientAccess.clientId,
    })
      .from(clientAccess)
      .innerJoin(firms, eq(firms.id, clientAccess.firmId))
      .where(and(eq(clientAccess.userId, userId), eq(firms.slug, firmSlug)));
    return row ?? null;
  });
}

/** Client-portal middleware: session + firm-scoped client context. */
export function clientPortalMiddleware(deps: AppDeps): MiddlewareFn<PortalState> {
  return async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    if (!user) return notFound();
    const scope = await resolveClientScope(deps, user.id, ctx.params.firmSlug);
    if (!scope) return notFound();
    ctx.state.user = user;
    ctx.state.clientScope = scope;
    return ctx.next();
  };
}

interface UploadRequestBody {
  filename?: unknown;
  sizeBytes?: unknown;
  claimedMime?: unknown;
  docType?: unknown;
  description?: unknown;
  requestId?: unknown;
  objectKey?: unknown;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readSize(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) ? value : -1;
}

/**
 * Step 1 of the upload flow: authorize the client, validate the size/MIME
 * allowlist, generate the object key SERVER-SIDE, return a short-lived
 * presigned PUT. Nothing is stored in the database yet — an upload that
 * never completes leaves no trace.
 */
export async function startUpload(
  deps: AppDeps,
  scope: ClientPortalScope,
  body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const input = (body ?? {}) as UploadRequestBody;
  const filename = readString(input.filename);
  const claimedMime = readString(input.claimedMime) || "application/octet-stream";
  const sizeBytes = readSize(input.sizeBytes);

  if (!filename) return { status: 400, payload: { error: "filename is required" } };
  if (!isSizeAllowed(sizeBytes)) {
    return {
      status: 400,
      payload: { error: `file size must be between 1 and ${MAX_UPLOAD_BYTES} bytes` },
    };
  }
  if (!isMimeAllowed(claimedMime)) {
    return { status: 400, payload: { error: "only PDF, PNG and JPEG files are accepted" } };
  }

  // The object key is generated here, never accepted from the client:
  // firms/{firm_id}/files/{file_id} (spec: Tenancy model).
  const fileId = crypto.randomUUID();
  const objectKey = `firms/${scope.firmId}/files/${fileId}`;
  const uploadUrl = await deps.storage.presignUpload(
    objectKey,
    claimedMime,
    UPLOAD_URL_TTL_SECONDS,
  );
  return { status: 200, payload: { objectKey, uploadUrl } };
}

/**
 * Step 2: the bytes are in the bucket. Verify the object exists, validate its
 * ACTUAL bytes (magic bytes — the browser Content-Type is advisory only),
 * then record metadata and flip the matching request item to received.
 */
export async function completeUpload(
  deps: AppDeps,
  scope: ClientPortalScope,
  userId: string,
  body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const input = (body ?? {}) as UploadRequestBody;
  const filename = readString(input.filename);
  const sizeBytes = readSize(input.sizeBytes);
  const docType = readString(input.docType) || "other";
  const description = readString(input.description) || null;
  const requestId = readString(input.requestId) || null;
  const objectKey = readString(input.objectKey);

  // The key must be one this flow could have issued: namespaced under the
  // caller's own firm. A client-supplied key pointing into another firm's
  // namespace is rejected before any storage call.
  if (!objectKey.startsWith(`firms/${scope.firmId}/files/`)) {
    return { status: 400, payload: { error: "invalid object key" } };
  }
  if (!filename) return { status: 400, payload: { error: "filename is required" } };
  if (!isSizeAllowed(sizeBytes)) {
    return {
      status: 400,
      payload: { error: `file size must be between 1 and ${MAX_UPLOAD_BYTES} bytes` },
    };
  }

  try {
    const result = await finalizeUpload(deps.db, deps.storage, {
      firmId: scope.firmId,
      clientId: scope.clientId,
      requestId,
      documentId: null,
      docType,
      description,
      filename,
      sizeBytes,
      objectKey,
      uploadedBy: userId,
    });
    return { status: 200, payload: { ...result } };
  } catch (err) {
    if (err instanceof UploadValidationError) {
      return { status: 400, payload: { error: err.message } };
    }
    throw err;
  }
}

/** Resubmission reuses the same finalize path with an existing document id. */
export async function resubmitUpload(
  deps: AppDeps,
  scope: ClientPortalScope,
  userId: string,
  documentId: string,
  body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const input = (body ?? {}) as UploadRequestBody;
  const objectKey = readString(input.objectKey);
  if (!objectKey.startsWith(`firms/${scope.firmId}/files/`)) {
    return { status: 400, payload: { error: "invalid object key" } };
  }
  const filename = readString(input.filename);
  if (!filename) return { status: 400, payload: { error: "filename is required" } };
  const sizeBytes = readSize(input.sizeBytes);
  if (!isSizeAllowed(sizeBytes)) {
    return {
      status: 400,
      payload: { error: `file size must be between 1 and ${MAX_UPLOAD_BYTES} bytes` },
    };
  }

  try {
    const result = await finalizeUpload(deps.db, deps.storage, {
      firmId: scope.firmId,
      clientId: scope.clientId,
      requestId: null,
      documentId,
      docType: readString(input.docType) || "other",
      description: readString(input.description) || null,
      filename,
      sizeBytes,
      objectKey,
      uploadedBy: userId,
    });
    return { status: 200, payload: { ...result } };
  } catch (err) {
    if (err instanceof UploadValidationError) {
      return { status: 400, payload: { error: err.message } };
    }
    throw err;
  }
}

/** Register the client portal routes on the Fresh app. */
export function registerClientPortalRoutes(app: PortalApp, deps: AppDeps): void {
  app.use("/c/:firmSlug", clientPortalMiddleware(deps));

  // The checklist: open requests first, then the client's upload history.
  app.get("/c/:firmSlug", async (ctx) => {
    const scope = ctx.state.clientScope!;
    return await withUserContext(deps.db, ctx.state.user!.id, async (tx) => {
      const requests = await tx.select({
        id: documentRequests.id,
        title: documentRequests.title,
        description: documentRequests.description,
        status: documentRequests.status,
      })
        .from(documentRequests)
        .where(eq(documentRequests.clientId, scope.clientId))
        .orderBy(desc(documentRequests.createdAt));
      const uploads = await tx.select({
        id: documents.id,
        docType: documents.docType,
        description: documents.description,
        status: documents.status,
        version: documents.currentVersion,
        createdAt: documents.createdAt,
      })
        .from(documents)
        .where(eq(documents.clientId, scope.clientId))
        .orderBy(desc(documents.createdAt));
      return page(html`
        <h1>Documents — ${scope.firmName}</h1>
        <p><a href="/portal">My portal</a> · <a href="/switch">Switch context</a></p>
        <h2>Requested from you</h2>
        ${requests.length === 0
          ? html`<p class="muted">Nothing requested yet — your accountant has not asked for documents.</p>`
          : html`<table><tr><th>Item</th><th>Notes</th><th>Status</th></tr>
            ${
            requests.map((r) =>
              html`
                <tr>
                  <td>${r.title}</td>
                  <td>${r.description ?? ""}</td>
                  <td>${r.status}</td>
                </tr>
              `
            )
          }
          </table>`}
        <h2>Upload a document</h2>
        <form data-start="/c/${ctx.params.firmSlug}/uploads/start"
          data-complete="/c/${ctx.params.firmSlug}/uploads/complete"
          data-redirect="/c/${ctx.params.firmSlug}">
          <label>File <input type="file" name="file" required accept=".pdf,.png,.jpg,.jpeg"></label>
          <label>Type
            <select name="docType">
              <option value="tax_return">Tax return</option>
              <option value="bank_statement">Bank statement</option>
              <option value="receipt">Receipt</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label>Description <input name="description"></label>
          <label>For request
            <select name="requestId">
              <option value="">— none —</option>
              ${requests.filter((r) => r.status === "open").map((r) =>
                html`<option value="${r.id}">${r.title}</option>`
              )}
            </select>
          </label>
          <p class="status muted"></p>
          <button type="submit">Upload</button>
        </form>
        <p class="muted">PDF, PNG or JPEG up to
          ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB. Files upload
          directly to secure storage and are checked before your firm sees
          them.</p>
        <script>${raw(DIRECT_UPLOAD_SCRIPT)}</script>
        <h2>Your uploads</h2>
        ${uploads.length === 0
          ? html`<p class="muted">No uploads yet.</p>`
          : html`<table><tr><th>Type</th><th>Description</th><th>Version</th><th>Status</th><th>Uploaded</th><th></th></tr>
            ${
            uploads.map((u) =>
              html`
                <tr>
                  <td>${u.docType}</td>
                  <td>${u.description ?? ""}</td>
                  <td>v${u.version}</td>
                  <td>${u.status}</td>
                  <td>${u.createdAt.toISOString().slice(0, 10)}</td>
                  <td><a href="/c/${ctx.params.firmSlug}/documents/${u
                    .id}/download">Download</a></td>
                </tr>
              `
            )
          }
          </table>`}
      `);
    });
  });

  // Client-direct upload, step 1: presigned PUT (JSON).
  app.post("/c/:firmSlug/uploads/start", async (ctx) => {
    const scope = ctx.state.clientScope!;
    // Upload scope: presigning is cheap for us but enables unbounded bucket
    // writes if left open. Firm-keyed.
    const limited = enforceDefaultLimit("upload", ctx.req, scope.firmId);
    if (limited) return limited;
    const body = await ctx.req.json().catch(() => null);
    const result = await startUpload(deps, scope, body);
    return json(result.payload, result.status);
  });

  // Client-direct upload, step 2: finalize (JSON).
  app.post("/c/:firmSlug/uploads/complete", async (ctx) => {
    const scope = ctx.state.clientScope!;
    const user = ctx.state.user!;
    // Upload scope: same budget as /start so a split-second start/complete
    // pair cannot be scripted past the limiter in bulk.
    const limited = enforceDefaultLimit("upload", ctx.req, scope.firmId);
    if (limited) return limited;
    const body = await ctx.req.json().catch(() => null);
    const result = await completeUpload(deps, scope, user.id, body);
    return json(result.payload, result.status);
  });

  // Client-direct resubmission of a rejected document (JSON).
  app.post("/c/:firmSlug/documents/:documentId/resubmit", async (ctx) => {
    const scope = ctx.state.clientScope!;
    const user = ctx.state.user!;
    // Upload scope: resubmission is the third upload-shaped write.
    const limited = enforceDefaultLimit("upload", ctx.req, scope.firmId);
    if (limited) return limited;
    const body = await ctx.req.json().catch(() => null);
    const result = await resubmitUpload(deps, scope, user.id, ctx.params.documentId, body);
    return json(result.payload, result.status);
  });

  // Download: the DB authorization check runs first; a client of another
  // firm gets 404, an authorized client gets a short-lived presigned URL.
  app.get("/c/:firmSlug/documents/:documentId/download", async (ctx) => {
    const scope = ctx.state.clientScope!;
    const user = ctx.state.user!;
    const download = await authorizeDownload(
      deps.db,
      deps.storage,
      scope.firmId,
      user.id,
      ctx.params.documentId,
      null,
    );
    if (!download) return notFound();
    return new Response(null, { status: 302, headers: { location: download.url } });
  });
}
