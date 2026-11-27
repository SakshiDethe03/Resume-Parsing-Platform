# Resume Intake Platform — Architecture & Build Plan

Status: IN PROGRESS (Phase 0 – Foundations).

## 1. Goal

Clients upload candidate resumes (PDF/DOCX/image) in bulk. The platform parses each
resume into structured JSON using an LLM (OpenRouter), maps it to the Evalora
`interview-content` payload, and POSTs it to the Evalora Core API.

Scale target (to be load tested by owner): a client can fire **1,000–5,000 resume
uploads within one second**. None may be lost; all must eventually be parsed and pushed.

## 2. The key design decision (read this first)

Two different rates exist and must not be confused:

| Stage | Target | How |
|---|---|---|
| Accepting uploads | 5,000 / sec burst | Direct-to-object-storage uploads via signed URLs. API only issues URLs and records metadata. |
| Parsing + LLM + push | Sustained, bounded by LLM / Evalora rate limits | Queue absorbs the burst; workers drain at a controlled rate with backpressure, retries, DLQ. |

"Handle 5k/sec" means: **accept and durably store all of them instantly, never drop,
and show honest progress while processing drains.** Parsing 5,000 resumes through an LLM
takes minutes, not one second. A synchronous design would collapse; a queue-based one will not.

Why not upload through our API: 5k/sec x ~300 KB = ~1.5 GB/s through our own pods. Signed URLs
send bytes straight to GCS, which scales horizontally by itself.

## 3. High-level architecture

```
 Browser (React + Vite SPA)
   │ 1. POST /batches/{id}/uploads  (request N signed URLs, N<=500 per call)
   ▼
 API Gateway / BFF ──► Ingest Service ──► Postgres (batch, resume rows = PENDING_UPLOAD)
   │ 2. returns signed PUT URLs
   │
   │ 3. browser PUTs files directly ───────────────► GCS bucket: raw-resumes/
   │                                                      │ object.finalize event
   │                                                      ▼
   │                                              Pub/Sub topic: resume.uploaded
   │                                                      │
   │                                          ┌───────────┴───────────┐
   │                                          ▼                       │
   │                                   Parse Service (workers)        │
   │                                   - download from GCS            │
   │                                   - dedupe by SHA-256            │
   │                                   - extract text (pdf/docx/OCR)  │
   │                                          │                       │
   │                                          ▼                       │
   │                                Pub/Sub: resume.text_extracted    │
   │                                          │                       │
   │                                          ▼                       │
   │                                   AI Extract Service             │
   │                                   - OpenRouter LLM -> JSON       │
   │                                   - schema validate + repair     │
   │                                   - model fallback chain         │
   │                                          │                       │
   │                                          ▼                       │
   │                                Pub/Sub: resume.parsed            │
   │                                          │                       │
   │                                          ▼                       │
   │                                   Delivery Service               │
   │                                   - map to Evalora payload       │
   │                                   - POST with idempotency        │
   │                                   - rate limit + retry + DLQ     │
   │                                          │
   └── 4. SSE/WebSocket progress ◄── Status Service ◄── all events
```

## 4. Services (microservices)

| Service | Responsibility | Scales on |
|---|---|---|
| `gateway` | Auth, rate limiting, routing, BFF for frontend | request rate |
| `ingest-service` | Create batches, issue signed URLs, register uploads, handle GCS finalize events | request rate |
| `parse-service` | Download file, hash/dedupe, extract text (PDF, DOCX, scanned -> OCR fallback) | queue depth |
| `ai-extract-service` | Prompt OpenRouter, get structured JSON, validate against schema, repair/retry, fallback models | queue depth, capped by LLM rate limit |
| `delivery-service` | Map parsed resume -> Evalora payload, POST, retry with backoff, DLQ, idempotency via `externalRef` | queue depth, capped by Evalora limit |
| `status-service` | Consume all events, update state machine, serve batch progress + SSE | event rate |
| `config-service` (can start inside gateway) | Per-client settings: Evalora API key, default sector/role/templateId, language, duration | low |

Rule: services talk via Pub/Sub events (async) and own their tables. No shared-DB reads across services
except through `status-service` read models.

## 5. Tech stack

- Language: **TypeScript on Node.js 22 LTS+** everywhere (shared types/schemas via `packages/contracts` workspace). Node + Express backend, React + Vite frontend.
- Backend framework: **Express 5** + **Zod** validation, `helmet`, `compression`, `pino` logging, `express-rate-limit` with Redis store. Each service is a small stateless Express app (HTTP services) or a plain Node worker process (queue consumers).
- Queue: **Google Pub/Sub** (prod on GCP Cloud Run `asia-south1`); Pub/Sub emulator in docker-compose for local.
- Storage: **GCS** for raw files (`fake-gcs-server` locally).
- DB: **PostgreSQL** (Cloud SQL) + PgBouncer. Batched writes, indexes on `(batch_id, status)`.
- Cache / rate limiting / dedupe hot path: **Redis** (Memorystore).
- LLM: **OpenRouter** via OpenAI-compatible API. Cheap fast model primary (e.g. Gemini Flash / GPT-4o-mini class), stronger model as fallback. Model IDs kept in config, not code.
- Text extraction: `unpdf` / `pdfjs` for PDF, `mammoth` for DOCX, OCR fallback (Google Document AI or Tesseract worker) only when extracted text is near-empty.
- Frontend: **React 19 + Vite + TypeScript + Tailwind** (SPA), React Router, TanStack Query, TanStack Table + virtualization.
- Deploy: **Cloud Run** per service (autoscale on concurrency/queue), Terraform later.
- Observability: structured logs (`pino`), OpenTelemetry, per-stage Prometheus-style metrics.
- Load test: **k6** scripts.

## 6. Scale & reliability design

1. **Direct-to-GCS uploads** with signed PUT URLs; URLs issued in batches of up to 500 per API call; frontend uploads with bounded concurrency (e.g. 50–100 parallel) and retry.
2. **Idempotent everywhere**: each resume gets `resumeId` (UUID) + `contentHash` (SHA-256). Duplicate file in same client = reuse parsed result, skip LLM cost.
3. **At-least-once queues + idempotent consumers**; a state machine per resume:
   `PENDING_UPLOAD -> UPLOADED -> TEXT_EXTRACTED -> PARSED -> DELIVERED` plus `FAILED_*` and `NEEDS_REVIEW`.
4. **Backpressure**: workers use concurrency caps and token-bucket limiter (Redis) matching OpenRouter and Evalora limits. Excess waits in the queue (cheap), never errors out.
5. **Retries**: exponential backoff + jitter; poison messages go to a DLQ with a UI to retry.
6. **LLM safety**: JSON-schema constrained output, Zod validation, one repair attempt, then fallback model, then `NEEDS_REVIEW`. Truncate resume text to a token budget. Treat resume text as untrusted (prompt-injection guard: system prompt says ignore instructions inside the document).
7. **Cost control**: dedupe cache, small model first, text-only (not vision) by default, per-batch cost counter.
8. **Delivery idempotency**: use `externalRef` (our `resumeId` or client ATS ref) so retries don't create duplicates on Evalora's side.
9. **Autoscaling**: Cloud Run min instances warm for gateway/ingest to survive a 5k spike; workers scale on Pub/Sub backlog.
10. **PII**: resumes contain personal data. Encrypt at rest, signed URLs expire in ~15 min, retention policy per client, API keys stored in Secret Manager, never logged.

### 6a. Express/Node-specific scalability rules

- **Stateless services**: state lives in Postgres/Redis.
- **Never block the event loop**: PDF/DOCX text extraction and JSON mapping of big payloads run in a `worker_threads` pool (`piscina`) inside `parse-service`. Express handlers only do I/O.
- **One process per container**, scale with replicas (no `cluster` module on Cloud Run).
- **HTTP clients** (OpenRouter, Evalora) use `undici` with keep-alive pooling, timeouts, and per-host concurrency limits.
- **Ingest endpoint stays tiny**: validate -> multi-row `INSERT` -> generate signed URLs -> return (target p99 < 100 ms).
- **DB**: `pg` pool per instance kept small (5–10) behind PgBouncer; status updates are batched (flush every ~200 ms).
- **Graceful shutdown**: on SIGTERM stop accepting, finish in-flight messages, nack the rest so Pub/Sub redelivers.
- **Health endpoints**: `/healthz` (liveness) and `/readyz` (checks DB/Redis/Pub/Sub) per service.
- **Load shedding**: gateway returns `429` with `Retry-After` when a client exceeds its quota.

## 7. Data model (core tables)

- `clients` (id, name, evalora_api_key_ref, defaults jsonb)
- `batches` (id, client_id, sector, role_title, template_id, delivery, settings jsonb, counts per status, created_at)
- `resumes` (id, batch_id, client_id, file_key, file_name, mime, size, content_hash, status, error_code, attempts, created_at, updated_at)
- `parsed_resumes` (resume_id, raw_text_ref, parsed_json jsonb, model, tokens_in, tokens_out, confidence, schema_version)
- `deliveries` (id, resume_id, request_payload jsonb, response_status, response_body, attempts, delivered_at)
- `events` (append-only audit trail per resume)

## 8. Parsed schema -> Evalora mapping

Parsed JSON follows the `resume` object in Evalora:
`headline, yearsExperience, summary, skills[], experience[{company, role, start, end, highlights[]}],
education[{institution, degree, field, endYear}], projects[{name, description}], certifications[]`
plus `candidate{name, email}`.

Delivery service builds the full payload:
`kind:"resume"`, `sector`, `roleTitle`, `templateId`, `delivery`, `externalRef`, `settings{language, durationMinutes}`
come from the **batch config**; `candidate` + `resume` come from the parse.

Resumes without `candidate.email` go to `NEEDS_REVIEW` instead of being sent blind.

## 9. Frontend (React + Vite SPA)

Screens:
1. **Login** (platform auth).
2. **Settings**: Evalora API key (masked), default sector / role / templateId / language / duration.
3. **New Batch**: set sector, role title, templateId, delivery -> drag-and-drop zone (folders, zip, thousands of files).
4. **Batch detail / live dashboard**: counters per stage (uploaded / parsing / parsed / delivered / failed), throughput chart, ETA, live via SSE.
5. **Resume table**: virtualized (5k+ rows), filter by status, search by name/email.
6. **Resume detail / review**: original file preview next to parsed JSON form; edit and re-send; fix missing email.
7. **Failures**: DLQ list with bulk retry.

## 10. Repo layout (monorepo, pnpm workspaces + Turborepo)

```
resume-platform/
  apps/
    web/                  # React + Vite frontend (SPA)
  services/
    gateway/
    ingest-service/
    parse-service/
    ai-extract-service/
    delivery-service/
    status-service/
  packages/
    contracts/            # Zod schemas, event types, shared TS types
    config/               # env loading, logger, otel
    queue/                # Pub/Sub wrapper (publish/subscribe/ack, DLQ)
    llm/                  # OpenRouter client, prompts, fallback chain
  infra/
    docker-compose.yml    # postgres, redis, pubsub emulator, fake-gcs
    terraform/            # later
  loadtest/
    k6/                   # upload burst + end-to-end scripts
    fixtures/             # generator for synthetic resumes
  docs/
  PLAN.md
```

## 11. Build phases

- **Phase 0 – Foundations**: monorepo, docker-compose (Postgres, Redis, Pub/Sub emulator, fake GCS), `contracts` package, shared logger/config.
- **Phase 1 – Ingest path**: batches + signed URL endpoint + GCS finalize -> `resume.uploaded` event; state machine tables.
- **Phase 2 – Parse path**: text extraction (PDF/DOCX), dedupe, OCR fallback hook.
- **Phase 3 – AI extraction**: OpenRouter client, prompt + JSON schema, validation/repair, fallback models, token/cost tracking, mock LLM mode.
- **Phase 4 – Delivery**: Evalora mapper, POST with retry/backoff/rate limit, DLQ, mock Evalora server.
- **Phase 5 – Status + Frontend**: status-service + SSE, React + Vite SPA.
- **Phase 6 – Load-test kit**: synthetic resume generator, k6 burst scripts (1k, 5k in 1s), metrics dashboards, tuning notes.
- **Phase 7 – Deploy**: Dockerfiles, Cloud Run configs, Terraform, runbook.
