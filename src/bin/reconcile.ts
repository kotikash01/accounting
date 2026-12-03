/**
 * Periodic seat-quantity reconciliation (spec criterion 5).
 *
 * Platform maintenance job: runs on the OWNER connection (MIGRATION_DATABASE_URL)
 * because it must read every firm globally — the RLS-restricted app role must
 * never see across firms. Schedule it (cron / Fly machine) like db:migrate.
 *
 *   deno task billing:reconcile
 */
import { closeDb, createDb } from "../db/client.ts";
import { envOr } from "../lib/env.ts";
import { createStripeClient, stripeConfigFromEnv } from "../lib/payments.ts";
import { reconcileSeatQuantities } from "../lib/billing.ts";
import "@std/dotenv/load";

const stripeConfig = stripeConfigFromEnv();
if (!stripeConfig) {
  console.error("billing:reconcile requires STRIPE_SECRET_KEY (and STRIPE_API_BASE in CI).");
  Deno.exit(2);
}

// Owner connection: reconciliation is a platform job, not an app-request path.
const db = createDb(envOr("MIGRATION_DATABASE_URL"));
const stripe = createStripeClient(stripeConfig);

try {
  const findings = await reconcileSeatQuantities(db, stripe);
  for (const f of findings) {
    if (f.error) {
      console.error(`[reconcile] firm ${f.firmId}: ERROR ${f.error}`);
    } else if (f.drifted) {
      console.log(
        `[reconcile] firm ${f.firmId}: DRIFT corrected (stripe ${f.actual} -> local ${f.expected})`,
      );
    } else {
      console.log(`[reconcile] firm ${f.firmId}: ok (quantity ${f.actual})`);
    }
  }
  console.log(`[reconcile] done: ${findings.length} firm(s) checked`);
} finally {
  await closeDb(db);
}
