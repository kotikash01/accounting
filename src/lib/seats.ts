/**
 * Seat accounting for ONE firm — the single definition of "how many seats is
 * this firm using?" (spec: Seat billing).
 *
 * Billable seat = any firm member with an active membership (owner, admin,
 * accountant) plus every pending, unexpired internal invitation (pending
 * invites RESERVE a seat so two concurrent invites cannot both observe the
 * last free seat). Clients never count. Expiry and revocation release the
 * reserved seat by construction — the count simply skips such invites.
 *
 * MUST be called inside the firm's RLS context; it locks the firm row first
 * so concurrent seat checks on the same firm serialize.
 */
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { firmMemberships, firms, invitations } from "../db/schema.ts";

/** Days a past-due firm may keep inviting before new invites freeze (M4). */
export const GRACE_WINDOW_DAYS = 14;

/**
 * Does billing allow NEW invitations right now? `past_due` firms keep full
 * access during the grace window (data is never touched); once the window
 * ends, new invites freeze until payment recovers. A canceled subscription
 * is frozen outright. This is ENFORCEMENT: it reads only the local snapshot,
 * never Stripe.
 */
export function billingBlocksInvites(
  firm: { billingStatus: string; graceUntil: Date | null },
  now: Date = new Date(),
): boolean {
  if (firm.billingStatus === "canceled") return true;
  if (
    firm.billingStatus === "past_due" &&
    (firm.graceUntil === null || firm.graceUntil.getTime() < now.getTime())
  ) {
    return true;
  }
  return false;
}

export interface SeatUse {
  /** Active members + pending unexpired internal invites. */
  used: number;
  limit: number;
  /** Local billing snapshot read under the same lock (enforcement input). */
  billingStatus: string;
  graceUntil: Date | null;
}

export async function internalSeatUse(
  tx: Tx,
  firmId: string,
  /** Exclude one invitation from the pending count (the one being redeemed —
   * its reservation converts into a membership, so it must not block itself). */
  excludeInvitationId?: string,
): Promise<SeatUse> {
  // Lock the firm row: serializes concurrent seat checks on the same firm.
  const [firm] = await tx.select({
    seatLimit: firms.seatLimit,
    billingStatus: firms.billingStatus,
    graceUntil: firms.graceUntil,
  }).from(firms).where(
    eq(firms.id, firmId),
  ).for("update");
  if (!firm) throw new Error(`firm not found: ${firmId}`);

  const [memberCount] = await tx.select({ n: sql<number>`count(*)::int` })
    .from(firmMemberships)
    .where(and(eq(firmMemberships.firmId, firmId), eq(firmMemberships.status, "active")));

  // Pending = unused, unrevoked, and NOT expired: an expired invite no longer
  // reserves a seat (spec: the reservation is released on expiry/revocation).
  const [inviteCount] = await tx.select({ n: sql<number>`count(*)::int` })
    .from(invitations)
    .where(and(
      eq(invitations.firmId, firmId),
      eq(invitations.inviteeType, "internal"),
      isNull(invitations.usedAt),
      isNull(invitations.revokedAt),
      gt(invitations.expiresAt, new Date()),
      excludeInvitationId ? sql`${invitations.id} <> ${excludeInvitationId}` : undefined,
    ));

  return {
    used: memberCount.n + inviteCount.n,
    limit: firm.seatLimit,
    billingStatus: firm.billingStatus,
    graceUntil: firm.graceUntil,
  };
}
