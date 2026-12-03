import {
  bigint,
  boolean,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Auth core tables (Better Auth models). Global, never tenant-owned:
 * a person may be an accountant in one firm and a client contact in another,
 * so authorization lives in membership tables, not here.
 */
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("user_email_idx").on(t.email)]);

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id").notNull(),
}, (t) => [uniqueIndex("session_token_idx").on(t.token)]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});

/** The tenant itself. RLS policy: id = app.firm_id. */
export const firms = pgTable("firms", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  seatLimit: integer("seat_limit").notNull().default(3),
  billingStatus: text("billing_status").notNull().default("active"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("firms_slug_idx").on(t.slug)]);

export type FirmRole = "owner" | "admin" | "accountant";
export type MembershipStatus = "active" | "revoked";

export const firmMemberships = pgTable("firm_memberships", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  userId: text("user_id").notNull(),
  role: text("role").$type<FirmRole>().notNull(),
  status: text("status").$type<MembershipStatus>().notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.firmId, t.id] }),
  uniqueIndex("firm_memberships_firm_user_active_idx")
    .on(t.firmId, t.userId)
    .where(sql`status = 'active'`),
]);

export const clients = pgTable("clients", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.firmId, t.id] }),
  uniqueIndex("clients_firm_email_idx").on(t.firmId, t.email),
]);

export const clientAccess = pgTable("client_access", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  clientId: uuid("client_id").notNull(),
  userId: text("user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.firmId, t.id] }),
  uniqueIndex("client_access_unique_idx").on(t.firmId, t.clientId, t.userId),
]);

export type InviteeType = "internal" | "client";

export const invitations = pgTable("invitations", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  email: text("email").notNull(),
  inviteeType: text("invitee_type").$type<InviteeType>().notNull(),
  role: text("role").notNull(),
  clientId: uuid("client_id"),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.firmId, t.id] }),
  uniqueIndex("invitations_token_hash_idx").on(t.tokenHash),
]);

/** Append-only seat audit. Never updated, never deleted. */
export const seatEvents = pgTable("seat_events", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  change: integer("change").notNull(),
  fromCount: integer("from_count").notNull(),
  toCount: integer("to_count").notNull(),
  reason: text("reason").notNull(),
  actorId: text("actor_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.firmId, t.id] })]);

// M2: documents ----------------------------------------------------------------

export type DocumentRequestStatus = "open" | "received";

export const documentRequests = pgTable("document_requests", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  clientId: uuid("client_id").notNull(),
  title: text("title").notNull(),
  description: text("description"),
  status: text("status").$type<DocumentRequestStatus>().notNull().default("open"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.firmId, t.id] })]);

export type DocumentStatus = "uploaded" | "pending_review" | "approved" | "rejected";

export const documents = pgTable("documents", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  clientId: uuid("client_id").notNull(),
  requestId: uuid("request_id"),
  docType: text("doc_type").notNull(),
  description: text("description"),
  status: text("status").$type<DocumentStatus>().notNull().default("uploaded"),
  currentVersion: integer("current_version").notNull().default(1),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.firmId, t.id] })]);

export const documentVersions = pgTable("document_versions", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  documentId: uuid("document_id").notNull(),
  version: integer("version").notNull(),
  objectKey: text("object_key").notNull(),
  filename: text("filename").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  uploadedBy: text("uploaded_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.firmId, t.id] }),
  uniqueIndex("document_versions_unique_version").on(t.firmId, t.documentId, t.version),
]);

/** Append-only document audit. Never updated, never deleted. */
export const documentStatusEvents = pgTable("document_status_events", {
  firmId: uuid("firm_id").notNull(),
  id: uuid("id").notNull().defaultRandom(),
  documentId: uuid("document_id").notNull(),
  fromStatus: text("from_status").$type<DocumentStatus | null>(),
  toStatus: text("to_status").$type<DocumentStatus>().notNull(),
  reason: text("reason"),
  actorId: text("actor_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.firmId, t.id] })]);
