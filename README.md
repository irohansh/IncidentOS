# IncidentOS

An autonomous SRE incident command system. It activates on a PagerDuty/webhook alert,
runs eight coordinated AI agents to diagnose root cause (grounded in a pgvector
knowledge base of past runbooks, postmortems and incidents), prepares runbook remediation
steps, drafts stakeholder communications, and writes the postmortem — with a
**human-in-the-loop approval gate before any remediation action executes**.

## Pipeline

```
Alert (webhook or SNS→SQS) → Triage → [Log Analyst → retrieve_context → Root Cause ∥ Comms]
→ retrieve_context → Runbook → [Human Approval Gate] → Executor → Validator → Postmortem
→ Slack Summary + Postgres Log → knowledge-base write-back (resolved + human-approved only)
```

The Log Analyst → Root Cause branch runs in parallel with Comms after Triage. Runbook runs once both complete.
The Executor runs a step **only** after explicit human approval; the Validator runs
after each executed step; the Postmortem runs once the incident is confirmed resolved.

## Getting started

```bash
npm install
cp .env.example .env          # fill in ANTHROPIC_API_KEY, DATABASE_URL at minimum

npm run dev                   # webhook server        → http://localhost:3000
npm run dashboard             # approval dashboard     → http://localhost:3001

npm test                      # unit tests (no API key or DB needed)
npm run build:api             # TypeScript build/type check
npm run test:run              # end-to-end run of the sample P0 alert (needs ANTHROPIC_API_KEY)
```

Fire a test alert at a running server (any payload matching `AlertSchema` in
`src/webhook/validation.ts`):

```bash
curl -X POST http://localhost:3000/webhook \
  -H 'Content-Type: application/json' \
  -d '{
    "incident_id": "INC-DEMO-001",
    "title": "P0: checkout-service error rate exceeded 90%",
    "alert_source": "pagerduty",
    "affected_services": ["checkout-service", "payment-gateway"],
    "started_at": "2026-08-03T12:00:00.000Z",
    "raw": {}
  }'
```

The canonical end-to-end fixture lives in `src/tests/fixtures/sample-alert.ts` and is
exercised by `npm run test:run`.

## Docker

Run both services (webhook + dashboard) without local Node setup:

```bash
cp .env.example .env          # set ANTHROPIC_API_KEY, DATABASE_URL
docker compose up --build
```

Postgres is not containerized — `DATABASE_URL` stays pointed at external Neon. See
[DOCKER.md](DOCKER.md) for build, logs, and running tests in-container.

## Architecture

| Layer | Location | Notes |
|-------|----------|-------|
| Agents | `src/agents/` | Typed wrappers — import these, never `callAgent` directly |
| Prompts | `src/prompts/` | One system prompt per agent |
| LLM entry point | `src/lib/callAgent.ts` | The only place Anthropic is called; logs tokens/duration per call |
| External I/O | `src/lib/mcpClient.ts` | Slack (`@slack/web-api`) + GitHub (`@octokit/rest`) |
| Metrics | `src/lib/metricsClient.ts` | Prometheus + Grafana; SSRF-guarded; zeros if unset |
| Approval gate | `src/lib/approvalGate.ts` | Polls Postgres for a human decision (5-min timeout) |
| Persistence | `src/lib/incidentStore.ts` | Every agent output → Postgres (Neon) |
| Orchestrator | `src/orchestrator.ts` | Wires the full pipeline |
| Webhook | `src/webhook/server.ts` | Express :3000, `POST /webhook`, `GET /health` |
| Dashboard | `src/app/` | Next.js App Router :3001, approve/reject UI, citations + retrievals |
| RAG | `src/rag/` | Embeddings, chunker, ingestion, `retrieve_context`, citation checks |
| Log reader | `src/lib/cloudwatchLogs.ts` | Read-only CloudWatch Logs Insights for the Log Analyst |
| SQS intake | `src/intake/` | SNS→SQS consumer with DLQ handling; shared intake with the webhook |
| Infrastructure | `terraform/` | ECR, ECS Fargate, RDS + pgvector, S3, SNS/SQS, Secrets Manager, IAM |

**Model routing:** Sonnet (`claude-sonnet-4-6`) for deep reasoning (Root Cause,
Runbook, Postmortem); Haiku (`claude-haiku-4-5`) for speed-critical roles (Triage,
Log Analyst, Comms, Executor, Validator). Each is overridable via `MODEL_<ROLE>`.

## RAG & AWS

```mermaid
flowchart LR
  subgraph Sources
    PD[PagerDuty / Grafana / Alertmanager]
    PUB[Alert publishers]
  end
  SNS[SNS alerts topic]
  SQS[SQS alerts]
  DLQ[(SQS DLQ)]
  subgraph VPC["VPC · ECS Fargate (private subnets)"]
    ALB[ALB] --> WH[webhook svc]
    ALB --> DB[dashboard svc]
    SQS --> IN[intake svc]
    WH --> Q[(incident_jobs)]
    IN --> Q
    Q --> W[worker svc · agents]
    KI[kb_ingest task · daily]
  end
  PD -->|HTTPS| ALB
  PUB -->|sns:Publish| SNS --> SQS
  SQS -->|after 5 receives| DLQ
  W -->|Logs Insights, read-only| CW[CloudWatch Logs]
  W -->|InvokeModel| BR[Bedrock Titan Embeddings v2]
  KI -->|InvokeModel| BR
  KI -->|Get/List| S3[(S3 knowledge bucket)]
  W -->|past_incidents/ PutObject| S3
  W --> RDS[(RDS PostgreSQL + pgvector)]
  KI --> RDS
  DB --> RDS
  W -->|Messages API| ANT[Claude API]
  SM[Secrets Manager] -.->|injected at task start| W & WH & DB
```

### Knowledge base (pgvector, no separate vector DB)

- **Store** — `knowledge_chunks` in the existing Postgres: `id` (citable, e.g.
  `runbook:crashloop-oom#2`), `source` (`runbook | postmortem | past_incident`),
  `source_id` (S3 key), `content`, `embedding vector(1024)` (HNSW cosine index),
  `metadata` (title, heading path, URI, content hash). `knowledge_sources` stores one
  content hash per document. Migration `005_knowledge.sql`.
- **S3 layout** — `s3://$KB_BUCKET/runbooks/*.yaml|*.md`, `postmortems/*.md`,
  `past_incidents/*.md`.
- **Ingestion** — `npm run kb:ingest` (or `-- --local <dir>` with the same layout).
  Documents are split into ~500-token chunks with ~75-token overlap (markdown-aware;
  YAML runbooks render one section per step). **Only changed files are re-embedded**:
  ETag fast path, then sha256 content hash; `--prune` removes deleted files. On AWS it runs
  as the `kb_ingest` task on an EventBridge schedule.
- **Embeddings** — Amazon Bedrock Titan Text Embeddings v2 behind the
  `EmbeddingProvider` interface (`src/rag/embeddings.ts`); `EMBEDDING_PROVIDER=fake` gives
  a deterministic offline provider for tests. The DB column is 1024-dimensional, so
  switching to a model with another dimension needs a migration.
- **Retrieval** — before Root Cause (and again before Runbook) the orchestrator embeds
  *alert + Log Analyst summary* (+ the top hypothesis for Runbook) and puts the top-5
  chunks by cosine similarity (above `RAG_MIN_SCORE`) into the prompt. The agent can call
  the `retrieve_context` tool up to `RAG_MAX_TOOL_CALLS` (2) more times. Every retrieval is
  logged to `retrieval_logs` (query, chunk ids, scores, embed/search latency), next to
  `agent_logs`.
- **Citations are enforced** — every hypothesis and every runbook step must cite ≥1 chunk
  id that was actually retrieved in that call. Missing or invented ids fail validation,
  trigger the existing corrective retry, then **fail closed**. If nothing relevant was
  retrieved, items must say so (`citations: []` + `no_context_reason`) and confidence is
  capped at 40. `RAG_ENABLED=false` restores the previous behaviour.
- **Retrieved text is untrusted** — chunks are wrapped in
  `<untrusted_retrieved_chunk id=… source=… ref=…>` delimiters (breakout sequences
  neutralised), the system preamble says they are data, `retrieve_context` is read-only,
  and every command still passes the command policy and the **unchanged** human approval
  gate.
- **Write-back** — after the postmortem, an incident is added as
  `past_incidents/<id>.md` only if it was **resolved** and at least one step **approved by
  a human** executed successfully in **real** mode (`src/rag/ingestIncident.ts`).

### Log Analyst (CloudWatch Logs)

`src/lib/cloudwatchLogs.ts` runs a Logs Insights query (`StartQuery` /
`GetQueryResults` / `StopQuery` only) for error-level events over
`[started_at − 30 min, now]` in `CLOUDWATCH_LOG_GROUP_MAP` (JSON service → groups) or
`CLOUDWATCH_LOG_GROUP_PREFIX + service`. Lines are secret-redacted and capped at 200.
The Log Analyst agent (Haiku) turns them into error signatures + a summary; with no
telemetry it reports `not_configured` / `unavailable` without calling the model.

### Alert intake via SNS → SQS

Publish an alert to the SNS topic with message attribute `source` =
`pagerduty | grafana | alertmanager | custom` (custom = `AlertSchema`). The intake
service (`npm run start:intake`) long-polls SQS and reuses the webhook adapters and the
same dedup/enqueue path:

| outcome | action |
|---|---|
| accepted / duplicate / ignored | delete message |
| database unavailable | keep, exponential visibility backoff; after 5 receives SQS moves it to the DLQ |
| invalid payload | sent to the DLQ immediately with a `failure_reason` attribute |

A CloudWatch alarm fires when the DLQ is not empty.

### Deploy to AWS (Terraform)

Everything is in `terraform/`: VPC, ALB (HTTPS with `certificate_arn`), ECR, ECS
Fargate (webhook, dashboard, worker, intake + one-off `migrate` / scheduled `kb_ingest`),
RDS PostgreSQL 16 (pgvector, forced TLS, password managed by RDS in Secrets Manager),
S3 knowledge bucket, SNS/SQS/DLQ, Secrets Manager, CloudWatch log groups.

**IAM is least-privilege, per task, with no access keys anywhere** — containers use
their task role through the AWS SDK default credential chain:

| task | AWS permissions |
|---|---|
| worker | `bedrock:InvokeModel` on Titan v2 only; `logs:StartQuery` on configured log groups (+ `GetQueryResults`/`StopQuery`); `s3:PutObject` on `past_incidents/*` |
| intake | receive/delete/change-visibility on the alerts queue; `sqs:SendMessage` on the DLQ |
| kb_ingest | `s3:ListBucket`/`GetObject` on the three KB prefixes; `bedrock:InvokeModel` |
| webhook, dashboard, migrate | none |

Each task's *execution* role can read only that task's secrets.

```bash
# 0. Enable access to amazon.titan-embed-text-v2:0 in the Bedrock console (region of choice).
cd terraform && cp terraform.tfvars.example terraform.tfvars   # edit
terraform init
terraform apply -target=aws_ecr_repository.app                 # repos first
cd .. && scripts/deploy/push-images.sh 2026-12-10-$(git rev-parse --short HEAD)
cd terraform && terraform apply -var image_tag=2026-12-10-<sha>

# 1. Secret values (never in Terraform state)
terraform output app_secret_names
aws secretsmanager put-secret-value --secret-id incidentos-prod/ANTHROPIC_API_KEY --secret-string "$ANTHROPIC_API_KEY"
#    …repeat for each listed secret

# 2. Schema (includes CREATE EXTENSION vector) and first ingestion
eval "$(terraform output -raw run_migrations_command)"
eval "$(terraform output -raw run_kb_ingest_command)"
```

Services that start before their secrets exist fail and are retried by ECS. The worker
runs with `EXECUTION_MODE=dry_run` unless you give it credentialed cluster access.

### RAG eval

`npm run eval -- --yes` replays 10 labeled synthetic incidents (`eval/incidents/`)
against a corpus of 13 postmortems + 6 runbooks (`eval/corpus/`, namespace `eval`) with
and without RAG, running Triage → Log Analyst → Root Cause only. It reports top-1 /
top-3 category accuracy, a Claude-judge score of the top hypothesis vs the labeled root
cause, gold-document recall@5, citation validity, tokens and latency, and writes
`eval/results/<run>.{md,json}`. It makes billed API calls (≈60 agent calls + 20 judge
calls) and refuses to run without `--yes`; use a scratch database. With n = 10 the
result is directional, not statistically significant.

## Security posture

- **Webhook authenticity** — HMAC-SHA256 signature verification (`PAGERDUTY_WEBHOOK_SECRET`),
  timing-safe, supports rotated signatures.
- **Input validation** — strict Zod schema on every alert; `helmet` headers; 512 KB body cap;
  rate limiting (20 req/min/IP). Link hrefs are restricted to `http(s)` (no `javascript:`/`data:`).
- **Human-in-the-loop** — no remediation runs without an explicit approval recorded in Postgres.
- **Command safety filter** — even after approval, a hard denylist blocks catastrophic
  patterns (root `rm`, `mkfs`/`dd`, `DROP`/`TRUNCATE`, cluster-level `kubectl delete`,
  shell substitution, download-and-execute, setuid, `/etc` tampering). Real execution is
  **off by default** (`ENABLE_REAL_EXECUTION=false`).
- **SSRF guard** — `PROMETHEUS_URL`/`GRAFANA_URL` must be `http(s)` and may not resolve to
  cloud metadata / loopback hosts (IPv4 and IPv6).
- **Dashboard auth** — `POST /api/approve` requires a bearer token when `DASHBOARD_API_KEY`
  is set (timing-safe compare); open in local dev when unset.
- **Least leakage** — 5xx responses never echo internal error detail; parameterized SQL
  throughout; graceful SIGTERM/SIGINT drain.

The security-critical pure functions (command denylist, SSRF guard, signature
verification, alert schema) are covered by unit tests in `src/tests/unit/` so a
regression in a filter regex fails CI rather than shipping silently.

## Testing

- `npm test` — Vitest unit suite (`src/tests/unit/`). No API key or database required.
- `npm run test:run` — end-to-end: fires a realistic P0 checkout-outage alert through the
  full pipeline. Requires `ANTHROPIC_API_KEY`; set `TEST_AUTO_APPROVE=true` to skip the
  human approval poll in CI.

Unit tests cover chunking, retrieval (SQL, threshold, logging, delimiter breakout),
citation enforcement end-to-end through `callAgent` (reject → retry → fail closed),
the tool-use loop, ingestion change detection, the CloudWatch reader, the SQS consumer
and the write-back gate.

CI (`.github/workflows/ci.yml`) runs the build, unit tests, `npm audit`, and
`terraform fmt` + `validate` on every push/PR.

## Environment variables

See `.env.example` for the full annotated list. Required: `ANTHROPIC_API_KEY`,
`DATABASE_URL` (or `PGHOST`/`PGUSER`/`PGPASSWORD`, as injected on ECS). RAG/AWS:
`EMBEDDING_PROVIDER`, `KB_BUCKET`, `CLOUDWATCH_LOG_GROUP_PREFIX`, `SQS_QUEUE_URL`. Everything else (Slack, GitHub, Prometheus, Grafana, branding, execution,
timing) is optional and degrades gracefully when unset.

## Database

Postgres with the `vector` extension (Neon, RDS, or the `pgvector/pgvector` image in
docker-compose). Schema and indexes live in `src/db/migrations/`; apply pending ones with:

```bash
npm run migrate
```
