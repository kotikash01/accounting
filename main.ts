import { createDb, type Db } from "./src/db/client.ts";
import { createAuth } from "./src/auth/auth.ts";
import { createApp, type PortalApp } from "./src/app.ts";
import { envOr } from "./src/lib/env.ts";
import { createStorage } from "./src/storage/storage.ts";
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

const app: PortalApp = createApp({ db, auth, storage });

// Dev/CI convenience: the bucket must exist before the first upload. R2
// buckets pre-exist in production, so a failure here is fatal by design.
await storage.ensureBucket();

const port = Number(Deno.env.get("PORT") ?? "8000");
app.listen({ port });
