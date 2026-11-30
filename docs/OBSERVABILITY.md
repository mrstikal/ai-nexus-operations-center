# Observability, Trace and Failure Inspection

The authoritative UI trace remains PostgreSQL: `nexus.trace_events` (allowlisted, redacted) plus
audit events, the workflow journal and execution receipts. OpenTelemetry is an optional diagnostic
export introduced in F51; it is never a business dependency, a source of authorization or a replay
test prerequisite.

## Signals and stable fields

| Signal | Where | Fields |
|---|---|---|
| HTTP span | API middleware | method, status, W3C trace id/span id/parent span id, correlation id |
| Broker publish/consume | AMQP message header `traceparent` | deterministic trace id derived from the event id, publisher span id |
| Workflow run | `workflow_runs` + trace events | definition/version, policy/model/config/prompt revisions, status, attempts, latency |
| Model call | `model_calls` + trace events | role, schema, route, mode, prompt/config revision, tokens, cost basis |
| Tool/simulator | trace events and command receipts | tool name/result summary, receipt key, entity versions |
| Failures | `dead_letters`, `action_executions` | reason code, bounded detail, attempts, safe next action |

W3C `traceparent` parsing accepts only version `00`, 32/16-hex non-zero identifiers and 2-hex flags.
A missing or forged header only affects diagnostics; correlation IDs remain available independently.

## Metrics

`packages/observability/src/metrics.ts` has a closed metric-name and label-key allowlist. Label
values are short lowercase tokens; user, case, document and evidence identifiers are rejected both by
key and by value shape. The series count is capped (200) and overflow increments
`nexus.telemetry.dropped.total` instead of growing memory. Counters cover dead letters, unknown
executions, budget rejections, model calls/tokens/cost; gauges cover outbox age/pending and failure
counts; model latency is an observation sum/count.

## Bounded export

`NEXUS_OTEL_ENDPOINT` (a fixed configured HTTP(S) URL) opts in to OTLP/HTTP export. When it is unset
the runtime is a no-op and replay/ordinary tests make zero external requests. The queue is bounded
(default 256, max 1024), a flush removes its batch before sending, and a per-flush timeout aborts a
slow exporter. Transport failure drops the batch and increments a counter; it never blocks or fails a
business command. Only allowlisted primitive attributes are exported (service, correlation, stage
ids, mode, role, provider, status, error class, HTTP method/status); prompts, document text,
addresses, tokens and user/case identifiers are not attribute keys.

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `NEXUS_OTEL_ENDPOINT` | unset | Opt-in collector base URL, e.g. `http://127.0.0.1:4318` |
| `NEXUS_OTEL_DISABLED` | unset | `true` forces a no-op even when an endpoint exists |
| `NEXUS_OTEL_TIMEOUT_MS` | 2000 | Per-flush abort timeout (100-10,000) |
| `NEXUS_OTEL_MAX_QUEUE` | 256 | Bounded span/metric queue (16-1024) |

## Local telemetry profile

The optional profile is separate from the core stack and publishes loopback-only ports:

```bash
docker compose -f infra/telemetry/compose.yaml --profile telemetry up -d
NEXUS_OTEL_ENDPOINT=http://127.0.0.1:4318 pnpm --filter @nexus/api dev
# Jaeger UI: http://127.0.0.1:16686, collector OTLP/HTTP: http://127.0.0.1:4318
```

The profile images are tag- and digest-pinned (`otel/opentelemetry-collector-contrib:0.166.0`,
`jaegertracing/jaeger:2.23.0`). The API exports the bounded batch after each finished HTTP response;
an exporter outage drops that batch and never retains a request.

`infra/telemetry/collector.yaml` bounds memory/batches and deletes user/case/document attribute keys
as a second defence; `infra/telemetry/jaeger.yaml` uses in-memory trace storage. Stopping the profile
or breaking the exporter leaves the application, replay and tests fully functional. No Langfuse,
ClickHouse, cloud account or external analytics is used.

## Health endpoints

- `GET /health/live` reports process liveness only.
- `GET /health/ready` reports the injected readiness provider (dependencies), separate from
  liveness.

## Failure inspection and safe retry

`/admin/failures` (admin only) lists sandbox-scoped dead letters and unknown executions. A dead
letter is retryable only when the durable inbox still holds the original consumer/event in the `dead`
state; the retry resets that row to `pending` with attempt zero and appends an `admin.failure.retry`
audit event. It never creates a new event, changes the envelope, bypasses approval/authorization or
revalidation, and a repeated poison delivery returns to the dead state. A broker-level dead letter
without an inbox row is inspect-only. Unknown commands have no retry/force-success endpoint: the API
returns 409 and the UI states that receipt reconciliation is required. The original execution row is
never rewritten.

## Verification

```bash
pnpm verify:phase F51
pnpm licenses:check
```

`tests/integration/f51-observability.test.ts` proves one linked trace across intake/publish/consume/
tool/model/simulator spans, W3C parsing, a bounded and non-blocking export queue, redaction/cardinality
rejection, scoped failure listing, dead-letter retry with audit, poison-repeat safety, unknown
execution immutability and API-role write limits. It uses no external collector and no paid call.
