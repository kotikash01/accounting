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

/** Auto-escaping HTML template tag: only SafeHtml values pass through raw. */
export class SafeHtml {
  constructor(readonly value: string) {}
}

export function raw(markup: string): SafeHtml {
  return new SafeHtml(markup);
}

export function html(
  strings: TemplateStringsArray,
  ...values: unknown[]
): string {
  let out = "";
  for (let i = 0; i < strings.length; i++) {
    out += strings[i];
    if (i < values.length) {
      const v = values[i];
      out += v instanceof SafeHtml ? v.value : esc(v);
    }
  }
  return out;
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
  .error { color: #b00020; } .ok { color: #1b5e20; } .muted { color: #666; }
  nav a { margin-right: 1rem; }
</style>`;

export function page(body: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><title>Accounting Portal</title>${HEAD}</head><body>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export function redirect(location: string, extraHeaders: HeadersInit = []): Response {
  return new Response(null, {
    status: 302,
    headers: [["location", location], ...normalizeHeaders(extraHeaders)],
  });
}

export function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

export function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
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
