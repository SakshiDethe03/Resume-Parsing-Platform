# Performance & Scaling Tuning Notes

## 1. Handling the 1,000–5,000 Upload Burst in 1 Second

- **Batch signed URLs (`CHUNK_SIZE=500`)**: 5,000 files require only **10 HTTP requests** to `POST /api/v1/batches/:id/uploads`. Each call performs a single `UNNEST` multi-row `INSERT` in Postgres and generates V4 signed URLs concurrently.
- **Gateway rate limiting (`RATE_LIMIT_MAX`)**: Default local limit is `1000` req/min per API key. For bulk UI clients and k6 burst runs, keep `CHUNK_SIZE=500` so 5,000 files only consume 10 requests (`+10` `/uploads/complete` calls).
- **Cloud Run warm instances**: Set `min-instances >= 2` on `gateway` and `ingest-service` in production to eliminate cold-start spikes during bursts.

## 2. Database Connection Pool & PgBouncer

- **Per-container `DB_POOL_MAX`**: Keep small (`5–10` per instance) so `replicas * DB_POOL_MAX` never exhausts Cloud SQL `max_connections`.
- **PgBouncer (transaction pooling)**: Put PgBouncer in front of Cloud SQL when running >10 Cloud Run replicas across the 6 services.
- **Hot indexes already provisioned** in `001_initial_schema.sql`:
  - `idx_resumes_batch_status ON resumes (batch_id, status)`
  - `idx_resumes_client_content_hash ON resumes (client_id, content_hash)`

## 3. Worker Concurrency & Backpressure

| Service | Key Tunables | Starting Recommendation |
|---|---|---|
| `parse-service` | `PARSE_WORKER_CONCURRENCY`, `PARSE_THREAD_POOL_SIZE` | `20` messages/replica, `4` Piscina threads (match vCPU count) |
| `ai-extract-service` | `AI_WORKER_CONCURRENCY`, `LLM_RATE_LIMIT_RPS`, `LLM_RATE_LIMIT_BURST` | Set `LLM_RATE_LIMIT_RPS` to ~80% of your OpenRouter tier RPM/60 |
| `delivery-service` | `DELIVERY_WORKER_CONCURRENCY`, `EVALORA_RATE_LIMIT_RPS`, `EVALORA_RATE_LIMIT_BURST` | Match confirmed Evalora API quota; excess stays safely queued in Pub/Sub |

## 4. Sustaining 5,000 Resumes Under 10 Minutes

- Target sustained drain rate: `5,000 / 600s ≈ 8.4 resumes/sec` (~500 RPM).
- With `LLM_RATE_LIMIT_RPS=10` and `EVALORA_RATE_LIMIT_RPS=20`, a 5,000-resume batch drains in **~8.5 minutes** (faster if duplicate SHA-256 resumes hit the dedupe cache and skip LLM extraction).
