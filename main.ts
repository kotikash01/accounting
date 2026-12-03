import { createDb, type Db } from "./src/db/client.ts";
import { createAuth } from "./src/auth/auth.ts";
import { createApp, type PortalApp } from "./src/app.ts";
import { envOr } from "./src/lib/env.ts";
import "@std/dotenv/load";

const db: Db = createDb(envOr("DATABASE_URL"));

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

const app: PortalApp = createApp({ db, auth });

const port = Number(Deno.env.get("PORT") ?? "8000");
app.listen({ port });
