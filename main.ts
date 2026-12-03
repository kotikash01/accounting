import { createDb, type Db } from "./src/db/client.ts";
import { createAuth } from "./src/auth/auth.ts";
import { createApp, type PortalApp } from "./src/app.ts";
import { envOr } from "./src/lib/env.ts";
import { createStorage } from "./src/storage/storage.ts";
import { createStripeClient, stripeConfigFromEnv } from "./src/lib/payments.ts";
import { seedPlanPrices } from "./src/lib/billing.ts";
import "@std/dotenv/load";

const db: Db = createDb(envOr("DATABASE_URL"));

const storage = createStorage({
  endpoint: Deno.env.get("S3_ENDPOINT") ?? "http://localhost:9000",
  region: Deno.env.get("S3_REGION") ?? "us-east-1",
  accessKeyId: Deno.env.get("S3_ACCESS_KEY_ID") ?? "",
  secretAccessKey: Deno.env.get("S3_SECRET_ACCESS_KEY") ?? "",
  bucket: Deno.env.get("S3_BUCKET") ?? "portal-documents",
});

const auth = createAuth({
  db,
  baseURL: envOr("APP_URL"),
  secret: envOr("AUTH_SECRET"),
  // Dev delivery: the sign-in link is printed to the server log until an email
  // provider is wired (M5 hardening).
  sendMagicLink: (email, url) => {
    console.log(`[magic-link] ${email}: ${url}`);
  },
});

// M3: Stripe (test mode by default — live keys are a production concern).
// Null when STRIPE_SECRET_KEY is unset: the Pay UI explains and the webhook
// route answers 501 instead of half-working.
const stripeConfig = stripeConfigFromEnv();
const stripe = stripeConfig
  ? { client: createStripeClient(stripeConfig), webhookSecret: stripeConfig.webhookSecret }
  : null;

// M4: seed the per-plan Stripe prices from the locked placeholder config
// (idempotent — plans already in plan_prices are skipped). With Stripe unset,
// billing runs local-only and the billing page says so.
if (stripe) {
  await seedPlanPrices(db, stripe.client);
}

const app: PortalApp = createApp({ db, auth, storage, stripe });

// Dev/CI convenience: the bucket must exist before the first upload. R2
// buckets pre-exist in production, so a failure here is fatal by design.
await storage.ensureBucket();

const port = Number(Deno.env.get("PORT") ?? "8000");
app.listen({ port });
