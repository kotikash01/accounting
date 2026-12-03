import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink } from "better-auth/plugins";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";

export interface AuthDeps {
  db: Db;
  baseURL: string;
  secret: string;
  /** Delivery edge — dev logs to console, tests capture, prod wires an email provider. */
  sendMagicLink: (email: string, url: string) => void | Promise<void>;
}

export function createAuth(deps: AuthDeps) {
  return betterAuth({
    appName: "client-portal",
    baseURL: deps.baseURL,
    secret: deps.secret,
    database: drizzleAdapter(deps.db, {
      provider: "pg",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
      },
    }),
    // Staff (owner/admin/accountant) get passwords; clients get magic links.
    // The organization() plugin is intentionally NOT used: firm membership is
    // our own tenancy model (firm_memberships / client_access / invitations
    // with composite tenant keys + RLS), and a second, parallel organization
    // graph would drift from it. See PR notes.
    emailAndPassword: { enabled: true },
    plugins: [
      magicLink({
        // Signature verified against better-auth 1.7.x types at build time.
        sendMagicLink: async (data) => {
          await deps.sendMagicLink(data.email, data.url);
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
