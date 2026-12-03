/**
 * Post-login routing (pure decision) plus the signup/login round trip through
 * the Fresh app.
 */
import { assert, assertEquals } from "@std/assert";
import { resolveLanding } from "../src/lib/routing.ts";
import { slugify } from "../src/lib/slug.ts";
import { appRequest, cookieOf, getHarness, seedFirm } from "./harness.ts";

Deno.test("resolveLanding: membership only → firm workspace", () => {
  assertEquals(resolveLanding({ firmSlugs: ["acme"], clientSlugs: [] }), {
    kind: "firm",
    slug: "acme",
  });
});

Deno.test("resolveLanding: client access only → portal", () => {
  assertEquals(resolveLanding({ firmSlugs: [], clientSlugs: ["acme", "beta"] }), {
    kind: "client",
    firms: ["acme", "beta"],
  });
});

Deno.test("resolveLanding: both → switcher", () => {
  assertEquals(resolveLanding({ firmSlugs: ["acme"], clientSlugs: ["beta"] }), {
    kind: "switch",
  });
});

Deno.test("resolveLanding: neither → onboarding", () => {
  assertEquals(resolveLanding({ firmSlugs: [], clientSlugs: [] }), { kind: "none" });
});

Deno.test("slugify produces URL-safe slugs", () => {
  assertEquals(slugify("Alpha Accounting LLP!"), "alpha-accounting-llp");
  assertEquals(slugify("   "), "firm");
});

const h = await getHarness();

Deno.test("signup creates a firm and lands the owner in their workspace", async () => {
  const form = new FormData();
  form.set("firmName", "Zeta Tax Advisors");
  form.set("name", "Zeta Owner");
  form.set("email", "zeta-owner@example.com");
  form.set("password", "long-enough-password");
  form.set("plan", "starter");

  const res = await appRequest(h, "/signup", { method: "POST", body: form });
  assertEquals(res.status, 302);
  const location = res.headers.get("location") ?? "";
  assert(location.startsWith("/f/zeta-tax-advisors"), `unexpected landing ${location}`);

  const cookie = cookieOf(res);
  assert(cookie.length > 0, "signup response sets a session cookie");
  const dashboard = await h.app.handler()(
    new Request(`http://localhost:8000${location}`, { headers: { cookie } }),
  );
  assertEquals(dashboard.status, 200);
  const body = await dashboard.text();
  assert(body.includes("Zeta Tax Advisors"));
  assert(body.includes("owner"));
});

Deno.test("login lands staff in workspace; wrong password rejected without enumeration", async () => {
  const firm = await seedFirm(h, "Eta Books");
  const form = new FormData();
  form.set("email", firm.owner.email);
  form.set("password", "correct-horse-battery");
  const res = await appRequest(h, "/login", { method: "POST", body: form });
  assertEquals(res.status, 302);
  assertEquals(res.headers.get("location"), `/f/${firm.slug}`);

  const bad = new FormData();
  bad.set("email", firm.owner.email);
  bad.set("password", "nope-nope-nope");
  const res2 = await appRequest(h, "/login", { method: "POST", body: bad });
  assertEquals(res2.status, 400);
});

Deno.test("magic link request responds identically for unknown emails (no enumeration)", async () => {
  const known = new FormData();
  known.set("email", "eta-books-owner@example.com");
  const unknown = new FormData();
  unknown.set("email", "nobody@nowhere.example");

  const r1 = await appRequest(h, "/login/magic", { method: "POST", body: known });
  const r2 = await appRequest(h, "/login/magic", { method: "POST", body: unknown });
  assertEquals(r1.status, r2.status);
  assertEquals(r1.headers.get("location"), r2.headers.get("location"));
});
