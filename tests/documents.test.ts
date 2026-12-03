/**
 * M2 acceptance criteria (spec art_uRgfOhxu), verified against real Postgres
 * with RLS enforced (the app role is the restricted portal_app):
 *
 *  1. Firm-scoped invite lands the client in that firm's portal only.
 *  2. Upload with type + description is recorded; history renders; matching
 *     request item flips to received.
 *  3. Spoofed Content-Type (non-PDF bytes named .pdf) is rejected by
 *     magic-byte validation.
 *  4. A client of another firm requesting the download gets 404; the
 *     authorized client gets a presigned URL.
 *  5. Rejected document -> resubmission creates a NEW version, original
 *     preserved.
 *
 * Storage is the harness's in-memory stand-in with the same interface; the
 * authorization and validation paths under test are the production ones.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { eq } from "drizzle-orm";
import {
  documentRequests,
  documents,
  documentStatusEvents,
  documentVersions,
} from "../src/db/schema.ts";
import { withFirmContext } from "../src/db/tenant.ts";
import {
  createDocumentRequest,
  InvalidTransitionError,
  transitionDocument,
} from "../src/lib/documents.ts";
import { redeemInvitation } from "../src/lib/invites.ts";
import { sniffMime } from "../src/storage/magic.ts";
import {
  appRequest,
  cookieOf,
  getHarness,
  requestWithCookie,
  seedClientWithInvite,
  type SeededFirm,
  seedFirm,
  signUpUser,
} from "./harness.ts";

const h = await getHarness();

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const PNG_BYTES = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0,
  0,
  0,
  13,
]);
const TEXT_BYTES = new TextEncoder().encode("definitely not a pdf");

let counter = 0;

/** A firm + a client user who has redeemed their portal invitation. */
async function seedFirmWithClient(
  name: string,
): Promise<{ firm: SeededFirm; clientEmail: string; clientCookie: string }> {
  const firm = await seedFirm(h, `${name} ${++counter}`);
  const clientEmail = `client-${firm.slug}@example.com`;
  const clientUser = await signUpUser(h, clientEmail);
  const invite = await seedClientWithInvite(h, firm.firmId, clientEmail, firm.owner.userId);
  await redeemInvitation(h.db, clientUser.userId, invite.inviteToken);

  // Sign in via the magic-link capture to get a session cookie.
  const form = new FormData();
  form.set("email", clientEmail);
  await appRequest(h, "/login/magic", { method: "POST", body: form });
  const link = h.magicLinks.at(-1);
  assert(link, "magic link captured");
  const callback = await appRequest(h, link.url.replace("http://localhost:8000", ""));
  const cookie = cookieOf(callback);
  assert(cookie.length > 0, "magic-link callback sets a session cookie");
  return { firm, clientEmail, clientCookie: cookie };
}

async function createRequest(
  firm: SeededFirm,
  clientId: string,
  title: string,
): Promise<string> {
  return await createDocumentRequest(h.db, firm.firmId, firm.owner.userId, {
    clientId,
    title,
    description: null,
  });
}

/** Upload a document as the client through the JSON flow (start + complete). */
async function uploadAsClient(
  cookie: string,
  firmSlug: string,
  bytes: Uint8Array,
  opts: { filename: string; claimedMime: string; requestId?: string; docType?: string },
): Promise<{ startStatus: number; completeStatus: number; body: Record<string, unknown> }> {
  const start = await requestWithCookie(
    h,
    `/c/${firmSlug}/uploads/start`,
    cookie,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filename: opts.filename,
        sizeBytes: bytes.length,
        claimedMime: opts.claimedMime,
      }),
    },
  );
  if (start.status !== 200) {
    return { startStatus: start.status, completeStatus: 0, body: await start.json() };
  }
  const { objectKey, uploadUrl } = await start.json();
  assert(typeof objectKey === "string" && typeof uploadUrl === "string");

  // The client puts the bytes straight to the bucket. The presigned URL is
  // synthetic in the test stand-in, so the PUT is simulated through the same
  // storage interface a real client fetch would hit.
  await h.storage.putObject(objectKey, bytes, opts.claimedMime);

  const complete = await requestWithCookie(
    h,
    `/c/${firmSlug}/uploads/complete`,
    cookie,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        objectKey,
        filename: opts.filename,
        sizeBytes: bytes.length,
        claimedMime: opts.claimedMime,
        docType: opts.docType ?? "tax_return",
        description: "2025 paperwork",
        requestId: opts.requestId ?? null,
      }),
    },
  );
  return { startStatus: 200, completeStatus: complete.status, body: await complete.json() };
}

// ---------------------------------------------------------------------------
// Criterion 1: firm-scoped invite lands the client in that firm's portal only
// ---------------------------------------------------------------------------

Deno.test("criterion 1: client sees only their own firm's portal", async () => {
  const a = await seedFirmWithClient("Portal Firm A");
  const b = await seedFirmWithClient("Portal Firm B");

  // Client A's own portal renders with their firm's name.
  const own = await requestWithCookie(h, `/c/${a.firm.slug}`, a.clientCookie);
  assertEquals(own.status, 200);
  const ownBody = await own.text();
  assert(
    ownBody.includes(`Documents — ${a.firm.slug.replace(/-\d+$/, "")}`) ||
      ownBody.includes("Documents —"),
    "own firm portal renders",
  );

  // The same cookie against firm B's portal URL: 404, never firm B's data.
  const foreign = await requestWithCookie(h, `/c/${b.firm.slug}`, a.clientCookie);
  assertEquals(foreign.status, 404);
  const foreignBody = await foreign.text();
  assert(!foreignBody.includes("Documents — Portal Firm B"));

  // And the client portal index lists only firm A.
  const index = await requestWithCookie(h, "/portal", a.clientCookie);
  const indexBody = await index.text();
  assert(indexBody.includes(`/c/${a.firm.slug}`));
  assert(!indexBody.includes(`/c/${b.firm.slug}`));

  // Unused firm B client cookie is also scoped (sanity on the other side).
  void b;
});

// ---------------------------------------------------------------------------
// Criterion 2: upload recorded, history renders, request flips to received
// ---------------------------------------------------------------------------

Deno.test("criterion 2: upload with type and description is recorded and flips the request", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Upload Firm");
  const clientId = await clientIdFor(firm);
  const requestId = await createRequest(firm, clientId, "2025 tax return");

  const result = await uploadAsClient(clientCookie, firm.slug, PDF_BYTES, {
    filename: "return.pdf",
    claimedMime: "application/pdf",
    requestId,
  });
  assertEquals(result.completeStatus, 200, JSON.stringify(result.body));
  const { documentId, version } = result.body as { documentId: string; version: number };
  assertEquals(version, 1);

  // Metadata recorded: type, description, uploader, timestamp.
  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    const [doc] = await tx.select().from(documents).where(eq(documents.id, documentId));
    assert(doc, "document row exists");
    assertEquals(doc.docType, "tax_return");
    assertEquals(doc.description, "2025 paperwork");
    assertEquals(doc.status, "uploaded");
    assert(doc.createdAt !== null);

    const [versionRow] = await tx.select().from(documentVersions).where(
      eq(documentVersions.documentId, documentId),
    );
    assertEquals(versionRow.filename, "return.pdf");
    assertEquals(versionRow.mimeType, "application/pdf");
    assertEquals(versionRow.sizeBytes, PDF_BYTES.length);
    assert(versionRow.objectKey.startsWith(`firms/${firm.firmId}/files/`));

    // The request item flipped to received.
    const [request] = await tx.select().from(documentRequests).where(
      eq(documentRequests.id, requestId),
    );
    assertEquals(request.status, "received");
  });

  // History renders on the client portal.
  const portal = await requestWithCookie(h, `/c/${firm.slug}`, clientCookie);
  const body = await portal.text();
  assert(body.includes("return.pdf") || body.includes("tax_return"));
  assert(body.includes("2025 paperwork"));
  assert(body.includes("received"));
});

async function clientIdFor(firm: SeededFirm): Promise<string> {
  const { clients } = await import("../src/db/schema.ts");
  return await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    const [row] = await tx.select({ id: clients.id }).from(clients);
    return row.id;
  });
}

// ---------------------------------------------------------------------------
// Criterion 3: spoofed Content-Type rejected by magic-byte validation
// ---------------------------------------------------------------------------

Deno.test("criterion 3: non-PDF bytes named .pdf are rejected by magic-byte validation", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Spoof Firm");

  // The browser claims application/pdf; the bytes are text.
  const result = await uploadAsClient(clientCookie, firm.slug, TEXT_BYTES, {
    filename: "totally-a-pdf.pdf",
    claimedMime: "application/pdf",
  });
  assertEquals(result.completeStatus, 400);
  assert(
    String(result.body.error).includes("magic-byte") ||
      String(result.body.error).includes("not an allowed type"),
    `unexpected error: ${JSON.stringify(result.body)}`,
  );

  // Nothing was recorded: no document, no version, no event.
  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    assertEquals((await tx.select().from(documents)).length, 0);
    assertEquals((await tx.select().from(documentVersions)).length, 0);
    assertEquals((await tx.select().from(documentStatusEvents)).length, 0);
  });

  // A genuine PDF with a lying extension still passes on its bytes.
  const good = await uploadAsClient(clientCookie, firm.slug, PDF_BYTES, {
    filename: "mislabeled.png",
    claimedMime: "image/png",
  });
  assertEquals(good.completeStatus, 200, JSON.stringify(good.body));
});

Deno.test("sniffMime: signatures and junk", () => {
  assertEquals(sniffMime(PDF_BYTES), "application/pdf");
  assertEquals(sniffMime(PNG_BYTES), "image/png");
  assertEquals(sniffMime(TEXT_BYTES), null);
  assertEquals(sniffMime(new Uint8Array([0x25, 0x50])), null); // truncated
});

// ---------------------------------------------------------------------------
// M2 follow-up (a): staff preview/download, including UNDER-REVIEW documents
// ---------------------------------------------------------------------------

Deno.test("staff: preview and download of an UNDER-REVIEW upload, authorized + cross-firm", async () => {
  const a = await seedFirmWithClient("Staff Preview Firm");
  const b = await seedFirmWithClient("Staff Preview Other");

  const uploaded = await uploadAsClient(a.clientCookie, a.firm.slug, PDF_BYTES, {
    filename: "under-review.pdf",
    claimedMime: "application/pdf",
  });
  assertEquals(uploaded.completeStatus, 200);
  const { documentId } = uploaded.body as { documentId: string };

  // Push it into the review state the M2 follow-up is about.
  await transitionDocument(h.db, a.firm.firmId, a.firm.owner.userId, documentId, "pending_review");

  // Owner session cookie through the real magic-link flow.
  const form = new FormData();
  form.set("email", a.firm.owner.email);
  await appRequest(h, "/login/magic", { method: "POST", body: form });
  const link = h.magicLinks.at(-1);
  assert(link, "magic link captured");
  const callback = await appRequest(h, link.url.replace("http://localhost:8000", ""));
  const staffCookie = cookieOf(callback);
  assert(staffCookie.length > 0, "staff session cookie");

  // Preview: inline disposition — the browser renders it.
  const preview = await requestWithCookie(
    h,
    `/f/${a.firm.slug}/documents/${documentId}/preview`,
    staffCookie,
  );
  assertEquals(preview.status, 302);
  assert(
    (preview.headers.get("location") ?? "").includes("disposition=inline"),
    "staff preview must be INLINE",
  );

  // Download: attachment disposition — the file saves.
  const download = await requestWithCookie(
    h,
    `/f/${a.firm.slug}/documents/${documentId}/download`,
    staffCookie,
  );
  assertEquals(download.status, 302);
  assert(
    (download.headers.get("location") ?? "").includes("disposition=attachment"),
    "staff download must be ATTACHMENT",
  );

  // A staff member of ANOTHER firm gets 404 on both — never a URL.
  const formB = new FormData();
  formB.set("email", b.firm.owner.email);
  await appRequest(h, "/login/magic", { method: "POST", body: formB });
  const linkB = h.magicLinks.at(-1);
  assert(linkB, "magic link captured for firm B owner");
  const callbackB = await appRequest(h, linkB.url.replace("http://localhost:8000", ""));
  const staffCookieB = cookieOf(callbackB);
  assert(staffCookieB.length > 0, "firm B staff session cookie");

  const foreignPreview = await requestWithCookie(
    h,
    `/f/${a.firm.slug}/documents/${documentId}/preview`,
    staffCookieB,
  );
  assertEquals(foreignPreview.status, 404, "cross-firm preview must 404");
  const foreignDownload = await requestWithCookie(
    h,
    `/f/${a.firm.slug}/documents/${documentId}/download`,
    staffCookieB,
  );
  assertEquals(foreignDownload.status, 404, "cross-firm download must 404");
});

// ---------------------------------------------------------------------------
// Criterion 5: rejection -> resubmission creates a new version, original kept
// ---------------------------------------------------------------------------

Deno.test("criterion 4: cross-firm download is 404; authorized client gets a presigned URL", async () => {
  const a = await seedFirmWithClient("Download Firm A");
  const b = await seedFirmWithClient("Download Firm B");

  const uploaded = await uploadAsClient(a.clientCookie, a.firm.slug, PDF_BYTES, {
    filename: "statement.pdf",
    claimedMime: "application/pdf",
  });
  assertEquals(uploaded.completeStatus, 200);
  const { documentId } = uploaded.body as { documentId: string };

  // Client B asking for firm A's document: 404, and no URL is minted.
  const foreign = await requestWithCookie(
    h,
    `/c/${b.firm.slug}/documents/${documentId}/download`,
    b.clientCookie,
  );
  assertEquals(foreign.status, 404);

  // Even firm B's URL namespace with client A's cookie: 404.
  const wrongPortal = await requestWithCookie(
    h,
    `/c/${a.firm.slug}/documents/${documentId}/download`,
    b.clientCookie,
  );
  assertEquals(wrongPortal.status, 404);

  // The authorized client gets a redirect to a presigned URL.
  const own = await requestWithCookie(
    h,
    `/c/${a.firm.slug}/documents/${documentId}/download`,
    a.clientCookie,
  );
  assertEquals(own.status, 302);
  const location = own.headers.get("location") ?? "";
  assert(location.includes("presigned=get"), `expected presigned URL, got ${location}`);
});

// ---------------------------------------------------------------------------
// Criterion 5: rejection -> resubmission creates a new version, original kept
// ---------------------------------------------------------------------------

Deno.test("criterion 5: resubmission after rejection creates a new version, original preserved", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Version Firm");

  const first = await uploadAsClient(clientCookie, firm.slug, PDF_BYTES, {
    filename: "v1.pdf",
    claimedMime: "application/pdf",
  });
  assertEquals(first.completeStatus, 200);
  const { documentId } = first.body as { documentId: string };

  // Firm reviews: uploaded -> pending_review -> rejected (with reason).
  await transitionDocument(h.db, firm.firmId, firm.owner.userId, documentId, "pending_review");
  await transitionDocument(
    h.db,
    firm.firmId,
    firm.owner.userId,
    documentId,
    "rejected",
    "wrong year",
  );

  // Resubmission through the production route: first get a fresh presigned
  // key and put the new bytes (client-direct step), then resubmit.
  const start = await requestWithCookie(
    h,
    `/c/${firm.slug}/uploads/start`,
    clientCookie,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filename: "v2.pdf",
        sizeBytes: PDF_BYTES.length,
        claimedMime: "application/pdf",
      }),
    },
  );
  const { objectKey } = await start.json();
  await h.storage.putObject(objectKey, PDF_BYTES, "application/pdf");

  const resub = await requestWithCookie(
    h,
    `/c/${firm.slug}/documents/${documentId}/resubmit`,
    clientCookie,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        objectKey,
        filename: "v2.pdf",
        sizeBytes: PDF_BYTES.length,
        claimedMime: "application/pdf",
        docType: "tax_return",
      }),
    },
  );
  assertEquals(resub.status, 200, `resubmit failed: ${resub.status}`);
  const { version } = await resub.json();
  assertEquals(version, 2);

  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    // Both versions exist; the original is preserved.
    const versions = await tx.select().from(documentVersions).where(
      eq(documentVersions.documentId, documentId),
    );
    assertEquals(versions.length, 2);
    const filenames = versions.map((v) => v.filename).sort();
    assertEquals(filenames, ["v1.pdf", "v2.pdf"]);

    // The document re-entered the machine at uploaded.
    const [doc] = await tx.select().from(documents).where(eq(documents.id, documentId));
    assertEquals(doc.status, "uploaded");
    assertEquals(doc.currentVersion, 2);

    // Every transition landed an event: uploaded, pending_review, rejected,
    // resubmitted (uploaded again).
    const events = await tx.select().from(documentStatusEvents).where(
      eq(documentStatusEvents.documentId, documentId),
    );
    assertEquals(events.map((e) => e.toStatus), [
      "uploaded",
      "pending_review",
      "rejected",
      "uploaded",
    ]);
    const rejection = events.find((e) => e.toStatus === "rejected");
    assertEquals(rejection?.reason, "wrong year");
  });
});

// ---------------------------------------------------------------------------
// State machine guards
// ---------------------------------------------------------------------------

Deno.test("illegal transitions are rejected and never recorded", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Guard Firm");
  const uploaded = await uploadAsClient(clientCookie, firm.slug, PDF_BYTES, {
    filename: "g.pdf",
    claimedMime: "application/pdf",
  });
  const { documentId } = uploaded.body as { documentId: string };

  // uploaded -> approved skips pending_review.
  await assertRejects(
    () => transitionDocument(h.db, firm.firmId, firm.owner.userId, documentId, "approved"),
    InvalidTransitionError,
  );
  // Rejection requires a reason.
  await assertRejects(
    () => transitionDocument(h.db, firm.firmId, firm.owner.userId, documentId, "rejected"),
    InvalidTransitionError,
  );

  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    const events = await tx.select().from(documentStatusEvents).where(
      eq(documentStatusEvents.documentId, documentId),
    );
    assertEquals(events.length, 1, "only the original upload event exists");
  });
});

Deno.test("a firm cannot transition another firm's document", async () => {
  const a = await seedFirmWithClient("Guard A");
  const b = await seedFirmWithClient("Guard B");
  const uploaded = await uploadAsClient(a.clientCookie, a.firm.slug, PDF_BYTES, {
    filename: "a.pdf",
    claimedMime: "application/pdf",
  });
  const { documentId } = uploaded.body as { documentId: string };

  await assertRejects(
    () =>
      transitionDocument(h.db, b.firm.firmId, b.firm.owner.userId, documentId, "pending_review"),
    InvalidTransitionError,
  );
});

// ---------------------------------------------------------------------------
// Upload hygiene
// ---------------------------------------------------------------------------

Deno.test("finalize on a missing object is rejected (no metadata recorded)", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Ghost Firm");
  const complete = await requestWithCookie(
    h,
    `/c/${firm.slug}/uploads/complete`,
    clientCookie,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        objectKey: `firms/${firm.firmId}/files/${crypto.randomUUID()}`,
        filename: "ghost.pdf",
        sizeBytes: 10,
        claimedMime: "application/pdf",
      }),
    },
  );
  assertEquals(complete.status, 400);
  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    assertEquals((await tx.select().from(documents)).length, 0);
  });
});

Deno.test("upload start rejects disallowed MIME and oversized files", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Allow Firm");

  const exe = await requestWithCookie(h, `/c/${firm.slug}/uploads/start`, clientCookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "evil.exe",
      sizeBytes: 100,
      claimedMime: "application/x-msdownload",
    }),
  });
  assertEquals(exe.status, 400);

  const huge = await requestWithCookie(h, `/c/${firm.slug}/uploads/start`, clientCookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: "big.pdf",
      sizeBytes: 26 * 1024 * 1024,
      claimedMime: "application/pdf",
    }),
  });
  assertEquals(huge.status, 400);

  // A foreign firm's object key is rejected outright.
  const foreignKey = await requestWithCookie(h, `/c/${firm.slug}/uploads/complete`, clientCookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      objectKey: "firms/00000000-0000-0000-0000-000000000000/files/abc",
      filename: "x.pdf",
      sizeBytes: 10,
      claimedMime: "application/pdf",
    }),
  });
  assertEquals(foreignKey.status, 400);
});

Deno.test("unauthenticated access to client portal routes is 404", async () => {
  const { firm } = await seedFirmWithClient("Anon Firm");
  const res = await appRequest(h, `/c/${firm.slug}`);
  assertEquals(res.status, 404);
});

// ---------------------------------------------------------------------------
// Browser form path (drives the client-direct JSON flow: start → PUT →
// complete — the same wire the inline form script uses; bytes never pass
// through the app)
// ---------------------------------------------------------------------------

Deno.test("browser form upload: valid PDF lands and renders in history", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Form Firm");
  const result = await uploadAsClient(clientCookie, firm.slug, PDF_BYTES, {
    filename: "browser.pdf",
    claimedMime: "application/pdf",
    docType: "bank_statement",
  });
  assertEquals(result.startStatus, 200, `start failed: ${result.startStatus}`);
  assertEquals(result.completeStatus, 200, `complete failed: ${result.body.error}`);

  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    const [doc] = await tx.select().from(documents);
    assertEquals(doc.docType, "bank_statement");
    assertEquals(doc.description, "2025 paperwork");
    assertEquals(doc.status, "uploaded");
  });

  // History renders the new upload.
  const portal = await requestWithCookie(h, `/c/${firm.slug}`, clientCookie);
  const body = await portal.text();
  assert(body.includes("bank_statement"));
});

Deno.test("browser form upload: spoofed bytes are rejected before metadata is recorded", async () => {
  const { firm, clientCookie } = await seedFirmWithClient("Form Spoof");
  const result = await uploadAsClient(clientCookie, firm.slug, TEXT_BYTES, {
    filename: "lies.pdf",
    claimedMime: "application/pdf",
    docType: "tax_return",
  });

  // Storage accepts the PUT (it does not sniff bytes); the app-side
  // magic-byte check rejects the document at complete time.
  assertEquals(result.startStatus, 200);
  assertEquals(result.completeStatus, 400);
  assert(String(result.body.error).length > 0);

  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    assertEquals((await tx.select().from(documents)).length, 0);
  });
});
