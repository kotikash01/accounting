/**
 * Minimal server-rendered HTML helpers for M1. M2+ introduces the real UI
 * layer; these keep M1 routes testable without a frontend stack.
 */

export function esc(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Marked-safe wrapper: interpolating a SafeHtml renders it raw. */
export class SafeHtml {
  constructor(readonly value: string) {}
}

/** Escape hatch for markup the app itself authored (never user data). */
export function raw(markup: string): SafeHtml {
  return new SafeHtml(markup);
}

/** Auto-escaping HTML template tag. Plain strings (user data) are escaped;
 * nested html`` fragments, arrays of them, and raw() markup pass through
 * unchanged — so `.map()` lists compose correctly instead of being
 * stringified into visible text. */
export function html(
  strings: TemplateStringsArray,
  ...values: unknown[]
): SafeHtml {
  let out = "";
  for (let i = 0; i < strings.length; i++) {
    out += strings[i];
    if (i < values.length) out += renderValue(values[i]);
  }
  return new SafeHtml(out);
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(renderValue).join("");
  return esc(value);
}

const HEAD =
  `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 44rem; padding: 0 1rem; color: #1a1a2e; }
  h1 { font-size: 1.4rem; } a { color: #2743c7; }
  form { margin: 1rem 0; padding: 1rem; border: 1px solid #ddd; border-radius: 8px; display: grid; gap: .5rem; max-width: 26rem; }
  input, select, button { font: inherit; padding: .4rem; }
  button { cursor: pointer; }
  table { border-collapse: collapse; } td, th { text-align: left; padding: .3rem .8rem .3rem 0; }
  /* Review-queue Actions cell (M5): each action is its own row-like block
     inside the cell so narrow viewports wrap instead of overlapping — the
     reject form's inline Reason input used to collide with the Approve
     button when both rendered in one inline row. */
  td.actions { min-width: 16rem; }
  td.actions form { display: flex; gap: .4rem; align-items: center; margin: .15rem 0; padding: 0; border: none; }
  td.actions label { display: flex; gap: .3rem; align-items: center; white-space: nowrap; }
  .error { color: #b00020; } .ok { color: #1b5e20; } .muted { color: #666; }
  nav a { margin-right: 1rem; }
</style>`;

export function page(body: SafeHtml | string, status = 200): Response {
  const markup = typeof body === "string" ? body : body.value;
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><title>Accounting Portal</title>${HEAD}</head><body>${markup}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export function redirect(location: string, extraHeaders: HeadersInit = []): Response {
  return new Response(null, {
    status: 302,
    headers: [["location", location], ...normalizeHeaders(extraHeaders)],
  });
}

export function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

export function badRequest(message: string): Response {
  return page(
    html`
      <h1>Something went wrong</h1>
      <p class="error">${message}</p>
      <p><a href="/">Back</a></p>
    `,
    400,
  );
}

export function conflict(message: string): Response {
  return page(
    html`
      <h1>Limit reached</h1>
      <p class="error">${message}</p>
      <p><a href="/">Back</a></p>
    `,
    409,
  );
}

function normalizeHeaders(init: HeadersInit): [string, string][] {
  if (Array.isArray(init)) return init as [string, string][];
  const h = new Headers(init);
  return [...h.entries()];
}
