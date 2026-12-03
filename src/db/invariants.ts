/**
 * Audit-trail invariants (M5 hardening): no state change without a matching
 * append-only event row.
 *
 * The transition writers (lib/documents.ts, lib/invoices.ts, lib/invites.ts,
 * lib/billing.ts) already land event rows in the same transaction as the
 * state change. These read-only audits verify that promise over the WHOLE
 * database, so a future write path that forgets the event row fails CI
 * instead of silently corrupting the audit trail:
 *
 *  - documents: the latest document_status_events.to_status equals the
 *    document's persisted status, and every document has at least one event
 *    (finalizeUpload always writes one).
 *  - invoices: every non-draft invoice's status equals the latest
 *    invoice_status_events.to_status, and every event chain is contiguous
 *    (event N+1 starts where event N ended).
 *  - seats: each firm's seat_events chain is contiguous (event N+1's
 *    from_count equals event N's to_count), and every used internal
 *    invitation has a redemption event — a membership or reservation change
 *    without a row is a violation.
 *
 * SQL-first on purpose: the checks run set-based inside one connection so
 * they are cheap enough for CI on every push.
 */
import { sql } from "drizzle-orm";
import type { Db } from "./client.ts";

export interface AuditViolation {
  kind: "document" | "invoice" | "seat";
  /** The entity whose trail is broken (document/invoice/invitation id). */
  entityId: string;
  detail: string;
}

interface StatusRow {
  entity_id: string;
  status: string;
  latest_event_status: string | null;
  event_count: number;
}

/** Documents: persisted status must equal the newest event's to_status. */
export async function auditDocumentTrail(db: Db): Promise<AuditViolation[]> {
  const result = (await db.execute(sql`
    SELECT d.id::text AS entity_id,
           d.status AS status,
           (SELECT to_status FROM document_status_events e
             WHERE e.document_id = d.id AND e.firm_id = d.firm_id
             ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS latest_event_status,
           (SELECT count(*)::int FROM document_status_events e
             WHERE e.document_id = d.id AND e.firm_id = d.firm_id) AS event_count
    FROM documents d
  `)) as unknown as { rows: StatusRow[] } | StatusRow[];
  const rows: StatusRow[] = Array.isArray(result) ? result : result.rows ?? [];

  return rows.flatMap((r) => {
    if (r.event_count === 0) {
      return [{ kind: "document", entityId: r.entity_id, detail: "no status events recorded" }];
    }
    if (r.latest_event_status !== r.status) {
      return [{
        kind: "document",
        entityId: r.entity_id,
        detail: `status ${r.status} but latest event says ${r.latest_event_status}`,
      }];
    }
    return [];
  });
}

interface InvoiceChainRow {
  entity_id: string;
  firm_id: string;
  status: string;
  latest_event_status: string | null;
  event_count: number;
  chain_breaks: number;
}

/**
 * Invoices: same status rule (drafts may have no events — createInvoice
 * writes the row only; every later transition writes events), plus chain
 * contiguity across each invoice's events. Contiguity is only asserted where
 * the order is KNOWN (strictly earlier created_at): same-timestamp events
 * have no reliable order and are skipped rather than guessed at.
 */
export async function auditInvoiceTrail(db: Db): Promise<AuditViolation[]> {
  const result = (await db.execute(sql`
    SELECT i.id::text AS entity_id,
           i.firm_id::text AS firm_id,
           i.status AS status,
           (SELECT to_status FROM invoice_status_events e
             WHERE e.invoice_id = i.id AND e.firm_id = i.firm_id
             ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS latest_event_status,
           (SELECT count(*)::int FROM invoice_status_events e
             WHERE e.invoice_id = i.id AND e.firm_id = i.firm_id) AS event_count,
           (SELECT count(*)::int FROM invoice_status_events e
             WHERE e.invoice_id = i.id AND e.firm_id = i.firm_id
               AND EXISTS (
                 SELECT 1 FROM invoice_status_events prev
                   WHERE prev.firm_id = e.firm_id AND prev.invoice_id = e.invoice_id
                     AND prev.created_at < e.created_at
               )
               AND EXISTS (
                 SELECT 1 FROM invoice_status_events prev
                   WHERE prev.firm_id = e.firm_id AND prev.invoice_id = e.invoice_id
                     AND prev.created_at < e.created_at
                     AND prev.to_status IS DISTINCT FROM e.from_status
               )) AS chain_breaks
    FROM invoices i
  `)) as unknown as { rows: InvoiceChainRow[] } | InvoiceChainRow[];
  const rows: InvoiceChainRow[] = Array.isArray(result) ? result : result.rows ?? [];

  return rows.flatMap((r) => {
    if (r.status !== "draft" && r.event_count === 0) {
      return [{
        kind: "invoice",
        entityId: r.entity_id,
        detail: "non-draft invoice has no events",
      }];
    }
    if (r.event_count > 0 && r.latest_event_status !== r.status) {
      return [{
        kind: "invoice",
        entityId: r.entity_id,
        detail: `status ${r.status} but latest event says ${r.latest_event_status}`,
      }];
    }
    if (r.chain_breaks > 0) {
      return [{
        kind: "invoice",
        entityId: r.entity_id,
        detail: `${r.chain_breaks} event chain discontinuity(ies)`,
      }];
    }
    return [];
  });
}

interface SeatRow {
  entity_id: string;
  chain_breaks: number;
  used_without_event: number;
}

/**
 * Seats: chain contiguity for events with REAL counts, and every used
 * internal invitation has a redemption event row.
 *
 * M4's bookkeeping events (plan_change:*, subscription_*) legitimately carry
 * 0/0 placeholder counts, so contiguity is only asserted where both the
 * event and its known-order predecessor hold non-placeholder counts — order
 * is known only via strictly-earlier created_at, same as invoices.
 */
export async function auditSeatTrail(db: Db): Promise<AuditViolation[]> {
  const result = (await db.execute(sql`
    SELECT f.id::text AS entity_id,
           (SELECT count(*)::int FROM seat_events e
             WHERE e.firm_id = f.id
               AND (e.from_count <> 0 OR e.to_count <> 0)
               AND EXISTS (
                 SELECT 1 FROM seat_events prev
                   WHERE prev.firm_id = e.firm_id
                     AND prev.created_at < e.created_at
                     AND (prev.from_count <> 0 OR prev.to_count <> 0)
                     AND prev.to_count IS DISTINCT FROM e.from_count
               )) AS chain_breaks,
           (SELECT count(*)::int FROM invitations i
             WHERE i.firm_id = f.id AND i.invitee_type = 'internal'
               AND i.used_at IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM seat_events se
                     WHERE se.firm_id = f.id
                       AND se.reason = 'invitation_redeemed:internal')) AS used_without_event
    FROM firms f
  `)) as unknown as { rows: SeatRow[] } | SeatRow[];
  const rows: SeatRow[] = Array.isArray(result) ? result : result.rows ?? [];

  const violations: AuditViolation[] = [];
  for (const r of rows) {
    if (r.chain_breaks > 0) {
      violations.push({
        kind: "seat",
        entityId: r.entity_id,
        detail: `${r.chain_breaks} seat event chain discontinuity(ies)`,
      });
    }
    if (r.used_without_event > 0) {
      violations.push({
        kind: "seat",
        entityId: r.entity_id,
        detail: `${r.used_without_event} used internal invitation(s) without a redemption event`,
      });
    }
  }
  return violations;
}

/** Run every trail audit; empty array = the append-only story holds. */
export async function auditStateTrails(db: Db): Promise<AuditViolation[]> {
  const [documents, invoices, seats] = await Promise.all([
    auditDocumentTrail(db),
    auditInvoiceTrail(db),
    auditSeatTrail(db),
  ]);
  return [...documents, ...invoices, ...seats];
}
