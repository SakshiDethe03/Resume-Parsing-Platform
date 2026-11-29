# k6 Load-Test Kit

## Prerequisites

1. Start local infrastructure (`postgres`, `redis`, `pubsub-emulator`, `fake-gcs`) and run migrations:
   ```bash
   pnpm infra:up
   pnpm infra:bootstrap
   pnpm db:migrate
   ```
2. Start services in mock LLM + mock Evalora mode (`LLM_MOCK_MODE=true`, `EVALORA_MOCK_MODE=true`):
   - `pnpm mock-evalora` (port `4099`)
   - `ingest-service` (`4001`), `parse-service` (`4002`), `ai-extract-service` (`4003`), `delivery-service` (`4004`), `status-service` (`4005`), `gateway` (`4000`)
   - Note: for 5,000-resume burst testing, increase `RATE_LIMIT_MAX` on `gateway` (e.g. `RATE_LIMIT_MAX=10000`) or test rate-limiting load shedding separately.

## 1. Signed-URL Burst Test (1,000 resumes in 1 second)

Tests issuing 1,000 signed PUT URLs (2 parallel chunks of 500) without waiting for storage PUTs:

```bash
k6 run -e TOTAL_RESUMES=1000 -e CHUNK_SIZE=500 -e UPLOAD_BYTES=false loadtest/k6/upload-burst.js
```

## 2. Signed-URL + GCS Burst Test (5,000 resumes)

Tests 5,000 resumes across 10 parallel 500-URL calls + direct PUTs to `fake-gcs` / GCS + `/uploads/complete`:

```bash
k6 run -e TOTAL_RESUMES=5000 -e CHUNK_SIZE=500 -e UPLOAD_BYTES=true loadtest/k6/upload-burst.js
```

## 3. End-to-End Pipeline Drain Test

Uploads synthetic resumes and polls `status-service` until all resumes reach `DELIVERED` and verifies `MOCK_EVALORA_URL/_mock/deliveries`:

```bash
k6 run -e TOTAL_RESUMES=200 -e MOCK_EVALORA_URL=http://localhost:4099 loadtest/k6/e2e-pipeline.js
```
