export const MODULE_PATH = import.meta.url;

/** Directory of the module containing this helper (deno std style). */
export function moduleDir(meta: ImportMeta): string {
  return new URL(".", meta.url).pathname.replace(/\/$/, "");
}

export function requireEnv(name: string, fallback?: string): string {
  const value = Deno.env.get(name) ?? fallback;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/** Default local/test URLs so `deno task test` works with zero configuration. */
export const DEFAULTS: Record<string, string> = {
  DATABASE_URL: "postgresql://portal_app:portal_app_dev@localhost:5432/portal_test",
  MIGRATION_DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/portal_test",
  APP_URL: "http://localhost:8000",
  AUTH_SECRET: "dev-secret-do-not-use-in-production",
  APP_ROLE_PASSWORD: "portal_app_dev",
};

export function envOr(name: string): string {
  return Deno.env.get(name) ?? DEFAULTS[name] ?? "";
}
