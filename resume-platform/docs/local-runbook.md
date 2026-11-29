# Local Development & Verification Runbook

## 1. Prerequisites

- Node.js 22+ (`v24.18.0` verified)
- `pnpm` (`10.12.1`)
- Docker Desktop (for Postgres, Redis, Pub/Sub emulator, and `fake-gcs-server`)
- Optional: [k6](https://k6.io/) for load testing

## 2. Start Local Infrastructure & Bootstrap Emulators

From `resume-platform/`:

```bash
cp .env.example .env
pnpm infra:up
pnpm infra:bootstrap
pnpm db:migrate
```

This starts:
- PostgreSQL (`localhost:5432`, user `resume`, password `resume`, db `resume_platform`)
- Redis (`localhost:6379`)
- Google Pub/Sub emulator (`localhost:8085`) with all topics, `.dlq` topics, and subscriptions created
- `fake-gcs-server` (`localhost:4443`) with bucket `raw-resumes`
- Default seeded client API key: `dev-local-api-key`

## 3. Build & Run Services Locally (Mock LLM + Mock Evalora)

```bash
pnpm build
```

Run each process in separate terminals from `resume-platform/`:

```bash
pnpm mock-evalora                                   # :4099
pnpm --filter @resume-platform/ingest-service dev   # :4001
pnpm --filter @resume-platform/parse-service dev    # :4002
pnpm --filter @resume-platform/ai-extract-service dev # :4003
pnpm --filter @resume-platform/delivery-service dev # :4004
pnpm --filter @resume-platform/status-service dev   # :4005
pnpm --filter @resume-platform/gateway dev          # :4000
pnpm --filter @resume-platform/web dev              # :5173
```

Open `http://localhost:5173`, click **Use local dev key (dev-local-api-key)**, and upload generated fixtures from `pnpm fixtures:generate --count 50`.
