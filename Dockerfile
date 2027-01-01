# ─────────────────────────────────────────────────────────────
# Hooklab API — Deno on Cloud Run
# ─────────────────────────────────────────────────────────────
FROM denoland/deno:alpine-2.5.6

WORKDIR /app

COPY deno.json deno.lock* ./
COPY server/ ./server/

RUN deno install --entrypoint server/main.ts server/workers/sandbox.worker.ts \
  && chown -R root:root /deno-dir

# Cloud Run injects PORT (default 8080)
ENV PORT=8080
EXPOSE 8080

# Run with minimal permissions — restrict file reads to the app directory only
USER deno
CMD ["deno", "run", \
     "--allow-net", \
     "--allow-env", \
     "--allow-read=/app", \
     "--unstable-worker-options", \
     "server/main.ts"]
