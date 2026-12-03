# OD-1 client portal — container image for Fly.io / Cloud Run.
# Deno Deploy is NOT the target (platform sunsets April 2027 — see runbook).
FROM denoland/deno:2.9.8

WORKDIR /app

# Cache dependencies first: a locked deno.json + deno.lock lets Docker layer
# caching skip reinstalls when only application code changes.
COPY deno.json deno.lock ./
RUN deno cache --unstable-lockfile-forward main.ts

COPY . .
RUN deno cache --unstable-lockfile-forward main.ts

# Non-root: the container platform's default user is root; the app needs none
# of its privileges (no ports <1024, no host filesystem writes).
USER deno

EXPOSE 8000

# Migrations are NOT run here — they are an owner-connection job
# (`deno task db:migrate` with MIGRATION_DATABASE_URL, release step, see
# docs/RUNBOOK.md). The container connects as the restricted app role.
CMD ["deno", "task", "start"]
