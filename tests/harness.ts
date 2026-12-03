import postgres from "postgres";

import { createApp, type PortalApp } from "../src/app.ts";
import { type Auth, createAuth } from "../src/auth/auth.ts";
import { createDb, type Db } from "../src/db/client.ts";
import { ensureAppRole, runMigrations } from "../src/db/migrate.ts";
import { envOr } from "../src/lib/env.ts";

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
  /** Owner connection URL (migrations, role checks). Never used by app code. */
  adminUrl: string;
}

let harnessPromise: Promise<Harness> | null = null;

/**
 * One harness per test process: a FRESH per-file database, real Postgres,
 * restricted app role so row level security is exercised exactly as in
 * production. `deno test` may run test files as parallel processes — each file
 * gets its own database so suites cannot truncate or migrate under each other.
 */
export function getHarness(): Promise<Harness> {
  harnessPromise ??= initHarness();
  return harnessPromise;
}

/** Derive an isolated database name from the test file being run. */
function testDbName(): string {
  const file = new URL(Deno.mainModule).pathname.split("/").pop() ?? "unknown";
  return `portal_test_${file.replace(/\.test\.ts$/, "").replace(/\W/g, "_")}`;
}

async function initHarness(): Promise<Harness> {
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
  const app = createApp({ db, auth });
  return { db, auth, app, magicLinks, adminUrl: fileAdminUrl };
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
