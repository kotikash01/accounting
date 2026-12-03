import { and, eq, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clientAccess, firmMemberships, invitations, seatEvents } from "../db/schema.ts";
import type { InviteeType } from "../db/schema.ts";
import { billingBlocksInvites, internalSeatUse } from "./seats.ts";

export const INVITE_TTL_DAYS = 7;

/** Days a past-due firm may keep inviting before new invites freeze (M4). */
export const GRACE_WINDOW_DAYS = 14;

/** Raised when the firm is at its plan's seat limit (409 + upgrade prompt). */
export class SeatLimitError extends Error {}

/** Raised when billing is canceled or the past-due grace window has ended. */
export class BillingFrozenError extends Error {}

/** Raised for unknown, used, revoked, or expired tokens — one opaque error. */
export class InvalidInvitationError extends Error {}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  // base64url: URL-safe for invite links.
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}

export interface CreateInvitationInput {
  firmId: string;
  email: string;
  inviteeType: InviteeType;
  role: string;
  clientId?: string | null;
  createdBy: string;
}

/**
 * Create an invitation. Seat accounting runs inside ONE transaction that locks
 * the firm row first: pending internal invitations reserve a seat, so two
 * concurrent invites cannot both observe the last free seat (spec, Seat
 * billing). Capacity is re-checked at acceptance (redeemInvitation).
 *
 * This is the authorization point — the local entitlement snapshot decides,
 * never Stripe. The Stripe quantity projection is synced by the CALLER after
 * this commits (see billing.syncSeatQuantityAfterCommit).
 */
export async function createInvitation(
  db: Db,
  input: CreateInvitationInput,
): Promise<{ invitationId: string; rawToken: string }> {
  const rawToken = newInviteToken();
  const tokenHash = hashToken(rawToken);
  const email = input.email.trim().toLowerCase();

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${input.firmId}, true)`);

    const seatUse = await internalSeatUse(tx, input.firmId);
    if (billingBlocksInvites(seatUse)) {
      throw new BillingFrozenError(
        "Billing is past due and the grace window has ended — new invitations are frozen. " +
          "Update payment in Billing to continue.",
      );
    }

    if (input.inviteeType === "internal") {
      if (seatUse.used >= seatUse.limit) {
        throw new SeatLimitError(
          `Seat limit reached (${seatUse.used}/${seatUse.limit}); upgrade the plan to invite more accountants.`,
        );
      }
    }

    const [invitation] = await tx.insert(invitations).values({
      firmId: input.firmId,
      email,
      inviteeType: input.inviteeType,
      role: input.role,
      clientId: input.clientId ?? null,
      tokenHash,
      createdBy: input.createdBy,
      expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000),
    }).returning({ id: invitations.id });

    await tx.insert(seatEvents).values({
      firmId: input.firmId,
      change: input.inviteeType === "internal" ? 1 : 0,
      fromCount: 0,
      toCount: 0,
      reason: `invitation_created:${input.inviteeType}`,
      actorId: input.createdBy,
    }).onConflictDoNothing();

    return { invitationId: invitation.id, rawToken };
  });
}

/**
 * Revoke a pending invitation: the reserved seat is released immediately
 * (the seat count reads revoked_at), so capacity re-opens for the next
 * invite. Idempotent — revoking twice changes nothing.
 */
export async function revokeInvitation(
  db: Db,
  input: { firmId: string; invitationId: string; actorId: string },
): Promise<boolean> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${input.firmId}, true)`);
    const updated = await tx.update(invitations)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(invitations.firmId, input.firmId),
        eq(invitations.id, input.invitationId),
        isNull(invitations.revokedAt),
        isNull(invitations.usedAt),
      ))
      .returning({ id: invitations.id });
    if (updated.length === 0) return false;
    const seatUse = await internalSeatUse(tx, input.firmId);
    await tx.insert(seatEvents).values({
      firmId: input.firmId,
      change: 0,
      fromCount: seatUse.used,
      toCount: seatUse.used,
      reason: "invitation_revoked",
      actorId: input.actorId,
    });
    return true;
  });
}

/**
 * Redeem a raw invite token for the given (already authenticated) user.
 *
 * The token is single-use: the invitation row is locked FOR UPDATE inside the
 * transaction and marked used atomically, so a second redemption — sequential
 * or concurrent — fails. Capacity is re-checked at acceptance: the reservation
 * created at invite time is verified against reality before a membership lands.
 */
export async function redeemInvitation(
  db: Db,
  userId: string,
  rawToken: string,
): Promise<{ firmId: string; inviteeType: InviteeType }> {
  const tokenHash = hashToken(rawToken);

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.invite_token', ${tokenHash}, true)`);

    const [invitation] = await tx.select().from(invitations).where(
      eq(invitations.tokenHash, tokenHash),
    ).for("update");
    if (!invitation) throw new InvalidInvitationError("invalid invitation token");

    if (
      invitation.usedAt !== null || invitation.revokedAt !== null ||
      invitation.expiresAt.getTime() < Date.now()
    ) {
      throw new InvalidInvitationError("invalid invitation token");
    }

    // From here on the transaction acts as the firm the token belongs to. The
    // firm id comes from the token-verified row — never from the request.
    await tx.execute(sql`select set_config('app.firm_id', ${invitation.firmId}, true)`);

    if (invitation.inviteeType === "internal") {
      // The invitation being redeemed already reserves a seat — exclude it
      // from the pending count so acceptance is a reservation→membership
      // conversion (net zero), not a double count.
      const seatUse = await internalSeatUse(tx, invitation.firmId, invitation.id);
      if (billingBlocksInvites(seatUse)) {
        throw new BillingFrozenError("billing frozen — new seats are suspended");
      }
      if (seatUse.used >= seatUse.limit) {
        throw new SeatLimitError("seat limit reached before acceptance");
      }
      await tx.insert(firmMemberships).values({
        firmId: invitation.firmId,
        userId,
        role: invitation.role as "admin" | "accountant",
        status: "active",
      });
    } else {
      if (invitation.clientId === null) {
        throw new InvalidInvitationError("client invitation is missing its client record");
      }
      await tx.insert(clientAccess).values({
        firmId: invitation.firmId,
        clientId: invitation.clientId,
        userId,
      });
    }

    await tx.update(invitations)
      .set({ usedAt: new Date() })
      .where(eq(invitations.tokenHash, tokenHash));

    await tx.insert(seatEvents).values({
      firmId: invitation.firmId,
      change: invitation.inviteeType === "internal" ? 1 : 0,
      fromCount: 0,
      toCount: 0,
      reason: `invitation_redeemed:${invitation.inviteeType}`,
      actorId: userId,
    });

    return { firmId: invitation.firmId, inviteeType: invitation.inviteeType };
  });
}

// Re-exported for callers that treat seat enforcement as one concern; the
// definitions live in seats.ts (internalSeatUse is shared with billing.ts).
export { internalSeatUse } from "./seats.ts";
