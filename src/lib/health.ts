/**
 * Health and readiness endpoints (M5).
 *
 * - /healthz — LIVENESS: process is up. Never touches the database; a
 *   database outage must not get the process killed by the orchestrator.
 * - /healthz/ready — READINESS: the process can serve real traffic — the
 *   database accepts queries (SELECT 1 through the app's own pool). This is
 *   also the canonical "wired correctly" probe for deploys.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

export function healthCheck(): Promise<Response> {
  return Promise.resolve(
    new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
  );
}

export async function readinessCheck(db: Db): Promise<Response> {
  try {
    await db.execute(sql`select 1`);
    return new Response(
      JSON.stringify({ status: "ready", db: "up" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  } catch (err) {
    // Readiness failures must say WHY (the runbook triages from this line),
    // and the error still reaches the structured log/tracker.
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: "error",
        event: "readiness_failed",
        error: message,
      }),
    );
    return new Response(
      JSON.stringify({ status: "unready", db: "down", error: message }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  }
}
