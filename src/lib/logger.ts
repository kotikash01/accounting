/**
 * Structured logging (M5): one JSON object per log line — parseable by the
 * container platform's log drain without a regex in sight.
 *
 * `log(level, event, fields)` is the whole API; a middleware wraps requests
 * with a request id and duration. Error tracking (Sentry-compatible
 * `captureError` hook) plugs in at the same choke point, so a crash can never
 * bypass both the log and the tracker.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, string | number | boolean | null>;

export interface LogSink {
  (level: LogLevel, line: string): void;
}

/** Default sink: stdout, one JSON line per entry (container log drain). */
const stdoutSink: LogSink = (_level, line) => console.log(line);

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const MIN_LEVEL: LogLevel = (() => {
  const raw = Deno.env.get("LOG_LEVEL") ?? "info";
  return raw in LEVEL_ORDER ? (raw as LogLevel) : "info";
})();

/** Settable so tests can capture output; production uses stdout. */
let sink: LogSink = stdoutSink;

/** Pluggable error tracker (e.g. Sentry SDK init in the entrypoint). */
let errorTracker: ((err: unknown, ctx: LogFields) => void) | null = null;

export function setLogSink(next: LogSink): void {
  sink = next;
}

export function setErrorTracker(
  tracker: ((err: unknown, ctx: LogFields) => void) | null,
): void {
  errorTracker = tracker;
}

export function log(level: LogLevel, event: string, fields: LogFields = {}): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  sink(level, line);
}

/** Log + forward to the error tracker. The choke point for `catch` blocks. */
export function logError(event: string, err: unknown, fields: LogFields = {}): void {
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  log("error", event, { ...fields, error: message, stack: stack ?? null });
  errorTracker?.(err, fields);
}

/* ------------------------------------------------------------------ request */

export function newRequestId(): string {
  return crypto.randomUUID();
}

const HEADER = "x-request-id";

/**
 * Request-logging middleware: assigns (or honors an inbound) x-request-id,
 * logs method/path/status/duration on completion, and exposes the id on the
 * response so errors correlate to exactly one request line.
 */
export function withRequestLogging(
  handler: (req: Request, requestId: string) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const requestId = req.headers.get(HEADER) ?? newRequestId();
    const started = Date.now();
    const fields: LogFields = {
      request_id: requestId,
      method: req.method,
      path: new URL(req.url).pathname,
    };
    try {
      const res = await handler(req, requestId);
      log("info", "request", {
        ...fields,
        status: res.status,
        duration_ms: Date.now() - started,
      });
      const headers = new Headers(res.headers);
      headers.set(HEADER, requestId);
      return new Response(res.body, { status: res.status, headers });
    } catch (err) {
      logError("request_crash", err, fields);
      return new Response("Internal Server Error", {
        status: 500,
        headers: { "content-type": "text/plain", [HEADER]: requestId },
      });
    }
  };
}
