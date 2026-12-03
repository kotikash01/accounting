import postgres from "postgres";

import { createApp, type PortalApp } from "../src/app.ts";
import { type Auth, createAuth } from "../src/auth/auth.ts";
import { createDb, type Db } from "../src/db/client.ts";
import { ensureAppRole, runMigrations } from "../src/db/migrate.ts";
import { envOr } from "../src/lib/env.ts";
import type { StripeClient } from "../src/lib/payments.ts";

export interface CapturedMagicLink {
  email: string;
  url: string;
}

export interface Harness {
  /** App-facing connection: the restricted portal_app role (RLS applies). */
  db: Db;
  auth: Auth;
  app: PortalApp;
  magicLinks: CapturedMagicLink[];
  /** In-memory storage stand-in (same interface as production storage). */
  storage: ReturnType<typeof createTestStorage>;
  /** Owner connection URL (migrations, role checks). Never used by app code. */
  adminUrl: string;
  /** Present only in the Stripe harness (getStripeHarness). */
  stripe: {
    client: StripeClient;
    webhookSecret: string;
    calls: object[];
    /** Test-controlled subscription state for retrieveSubscription lookups. */
    subscriptionStates: Map<string, { status: string; metadata: Record<string, string> }>;
  } | null;
}

let harnessPromise: Promise<Harness> | null = null;
let stripeHarnessPromise: Promise<Harness> | null = null;

/**
 * One harness per test process: a FRESH per-file database, real Postgres,
 * restricted app role so row level security is exercised exactly as in
 * production. `deno test` may run test files as parallel processes — each file
 * gets its own database so suites cannot truncate or migrate under each other.
 */
export function getHarness(): Promise<Harness> {
  harnessPromise ??= initHarness(null);
  return harnessPromise;
}

/**
 * Same, but the app is wired with a FAKE Stripe client that records the
 * exact form fields sent to the Stripe API (M3 tests assert the direct-charge
 * headers and that no application fee is applied) and a fixed webhook secret
 * for signing test webhook payloads.
 */
export function getStripeHarness(): Promise<Harness> {
  const subscriptionStates = new Map<
    string,
    { status: string; metadata: Record<string, string> }
  >();
  stripeHarnessPromise ??= initHarness(
    (calls) => ({
      createInvoiceCheckoutSession(input) {
        calls.push({ op: "createInvoiceCheckoutSession", ...input });
        return Promise.resolve({
          sessionId: `cs_test_${calls.length}`,
          url: `https://checkout.stripe.com/c/test-session-${calls.length}`,
        });
      },
      createCustomer(input) {
        calls.push({ op: "createCustomer", ...input });
        return Promise.resolve({ customerId: `cus_test_${calls.length}` });
      },
      createSubscriptionCheckoutSession(input) {
        calls.push({ op: "createSubscriptionCheckoutSession", ...input });
        return Promise.resolve({
          sessionId: `cs_sub_test_${calls.length}`,
          url: `https://checkout.stripe.com/c/sub-test-${calls.length}`,
        });
      },
      updateSubscriptionItemQuantity(input) {
        calls.push({ op: "updateSubscriptionItemQuantity", ...input });
        return Promise.resolve({
          itemId: input.subscriptionItemId,
          quantity: input.quantity,
        });
      },
      retrieveSubscriptionItem(subscriptionItemId: string) {
        calls.push({ op: "retrieveSubscriptionItem", subscriptionItemId });
        // Reported quantity 0 makes drift detectable: local use > 0 must
        // surface as a drift finding, never silently pass.
        return Promise.resolve({ quantity: 0, priceId: null });
      },
      retrieveSubscription(subscriptionId: string) {
        calls.push({ op: "retrieveSubscription", subscriptionId });
        const state = subscriptionStates.get(subscriptionId) ??
          { status: "active", metadata: {} };
        return Promise.resolve(state);
      },
      createPerSeatPrice(input) {
        calls.push({ op: "createPerSeatPrice", ...input });
        return Promise.resolve({
          productId: `prod_test_${calls.length}`,
          priceId: `price_test_${calls.length}`,
        });
      },
    }),
    subscriptionStates,
  );
  return stripeHarnessPromise;
}

const STRIPE_WEBHOOK_SECRET = "whsec_test_secret_m3";

/** Derive an isolated database name from the test file being run. */
function testDbName(): string {
  const file = new URL(Deno.mainModule).pathname.split("/").pop() ?? "unknown";
  return `portal_test_${file.replace(/\.test\.ts$/, "").replace(/\W/g, "_")}`;
}

async function initHarness(
  stripeSessionFactory:
    | ((
      calls: object[],
      subscriptionStates: Map<string, { status: string; metadata: Record<string, string> }>,
    ) => StripeClient)
    | null,
  subscriptionStates: Map<string, { status: string; metadata: Record<string, string> }> = new Map(),
): Promise<Harness> {
  const adminUrl = envOr("MIGRATION_DATABASE_URL");
  const dbName = testDbName();
  const swapDb = (url: string) => url.replace(/\/[^/?]+$/, `/${dbName}`);

  // Create a clean database for this file (parallel-safe: per-file name).
  const bootstrap = postgres(adminUrl.replace(/\/[^/?]+$/, "/postgres"), { max: 1 });
  try {
    await bootstrap.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await bootstrap.unsafe(`CREATE DATABASE ${dbName}`);
  } finally {
    await bootstrap.end({ timeout: 5 });
  }

  const fileAdminUrl = swapDb(adminUrl);
  await runMigrations({ databaseUrl: fileAdminUrl });
  await ensureAppRole(fileAdminUrl, envOr("APP_ROLE_PASSWORD"));

  const db = createDb(swapDb(envOr("DATABASE_URL")));
  const magicLinks: CapturedMagicLink[] = [];
  const auth = createAuth({
    db,
    baseURL: "http://localhost:8000",
    secret: "test-secret-not-for-production",
    sendMagicLink: (email, url) => {
      magicLinks.push({ email, url });
    },
  });
  const storage = createTestStorage();
  const stripeCalls: object[] = [];
  const stripe = stripeSessionFactory
    ? {
      client: stripeSessionFactory(stripeCalls, subscriptionStates),
      webhookSecret: STRIPE_WEBHOOK_SECRET,
    }
    : null;
  const app = createApp({ db, auth, storage, stripe });
  return {
    db,
    auth,
    app,
    magicLinks,
    storage,
    adminUrl: fileAdminUrl,
    stripe: stripe
      ? {
        client: stripe.client,
        webhookSecret: STRIPE_WEBHOOK_SECRET,
        calls: stripeCalls,
        subscriptionStates,
      }
      : null,
  };
}

/**
 * Test stand-in for the S3-compatible storage (MinIO in CI): an in-memory
 * bucket with the same interface. Presigned URLs are synthetic — the tests
 * assert they are minted after authorization, not that they are S3 signatures.
 */
function createTestStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    bucket: "test-bucket",
    ensureBucket: () => Promise.resolve(),
    presignUpload: (key: string, contentType: string, _expiresIn: number) => {
      void contentType;
      return Promise.resolve(`http://localhost:9000/test-bucket/${key}?presigned=put`);
    },
    presignDownload: (key: string, _expiresIn: number, disposition?: "inline" | "attachment") => {
      // Disposition rides in the fake URL so tests can assert what the
      // browser would do with the presigned response.
      return Promise.resolve(
        `http://localhost:9000/test-bucket/${key}?presigned=get&disposition=${
          disposition ?? "attachment"
        }`,
      );
    },
    putObject: (key: string, bytes: Uint8Array, contentType: string) => {
      objects.set(key, { bytes, contentType });
      return Promise.resolve();
    },
    objectExists: (key: string) => Promise.resolve(objects.has(key)),
    readHead: (key: string, length: number) => {
      const obj = objects.get(key);
      if (!obj) return Promise.reject(new Error("object not found"));
      return Promise.resolve(obj.bytes.slice(0, length));
    },
  };
}

/* ------------------------------------------------------------------ helpers */

export function appRequest(h: Harness, path: string, init?: RequestInit): Promise<Response> {
  return h.app.handler()(new Request(`http://localhost:8000${path}`, init));
}

export function cookieOf(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

export function requestWithCookie(
  h: Harness,
  path: string,
  cookie: string,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (cookie) headers.set("cookie", cookie);
  return appRequest(h, path, { ...init, headers });
}

export interface StaffUser {
  userId: string;
  email: string;
  cookie: string;
}

export async function signUpUser(
  h: Harness,
  email: string,
  password = "correct-horse-battery",
  name = email.split("@")[0],
): Promise<StaffUser> {
  const result = await h.auth.api.signUpEmail({
    body: { name, email, password },
    returnHeaders: true,
  });
  const response: unknown = result.response;
  if (typeof response !== "object" || response === null || !("user" in response)) {
    throw new Error(`signup failed for ${email}`);
  }
  const { user } = response as { user: { id: string } };
  if (!user?.id) throw new Error(`signup failed for ${email}`);
  return {
    userId: user.id,
    email,
    cookie: result.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
  };
}

export interface SeededFirm {
  firmId: string;
  slug: string;
  owner: StaffUser;
}

export async function seedFirm(
  h: Harness,
  name: string,
  plan?: string,
): Promise<SeededFirm> {
  const { createFirmWithOwner } = await import("../src/lib/firms.ts");
  const owner = await signUpUser(h, `${slugEmail(name)}-owner@example.com`);
  const firm = await createFirmWithOwner(h.db, {
    name,
    ownerUserId: owner.userId,
    plan,
  });
  return { firmId: firm.firmId, slug: firm.slug, owner };
}

export interface SeededClient {
  clientId: string;
  inviteToken: string;
  email: string;
}

export async function seedClientWithInvite(
  h: Harness,
  firmId: string,
  email: string,
  createdById: string | null = null,
): Promise<SeededClient> {
  const { createClientWithAccess } = await import("../src/lib/firms.ts");
  const { createInvitation } = await import("../src/lib/invites.ts");
  const clientId = await createClientWithAccess(h.db, firmId, {
    name: email.split("@")[0],
    email,
  });
  const { rawToken } = await createInvitation(h.db, {
    firmId,
    email,
    inviteeType: "client",
    role: "client",
    clientId,
    createdBy: createdById ?? "",
  });
  return { clientId, inviteToken: rawToken, email };
}

function slugEmail(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}
