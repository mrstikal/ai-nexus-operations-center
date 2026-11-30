# ADR 008: Database trace is authoritative; OpenTelemetry is an optional local export

Status: accepted (F51). Supersedes no decision; expands the fixed ADR 008 summary.

## Context

The application records workflow, model, tool, simulator, audit and human-decision history in
PostgreSQL. Technical reviewers need distributed views across API -> outbox -> broker -> worker ->
gateway/tool -> simulator, but telemetry must not become a business dependency, must not leak
contents, and must not require a cloud account. A previous plan alternative considered Langfuse; the
fixed ADR 008 rejects it because additional backing services are unnecessary and external SaaS could
leak data.

## Decision

1. `nexus.trace_events`, `audit_events`, the workflow journal and command receipts remain the
   authoritative trace. Diagnostics never grant authority and UI users see only redacted data.
2. F51 adds an in-process OpenTelemetry-compatible layer: W3C `traceparent` helpers, a bounded metric
   registry with a closed label allowlist, and an OTLP/HTTP JSON exporter. It has no SDK dependency,
   no default endpoint and no automatic network call.
3. Export is opt-in through a fixed configured `NEXUS_OTEL_ENDPOINT`. The queue is bounded, flushes
   time out, failures drop the batch, and an exporter outage cannot fail or block a command.
4. Broker propagation uses a `traceparent` AMQP header whose trace id is derived deterministically
   from the event id; correlation IDs remain available when no context exists.
5. The local profile (`infra/telemetry/`) runs a collector and Jaeger with in-memory storage and
   loopback-only ports. Core start, replay and ordinary CI never start it.
6. Failure inspection is read-mostly: dead-letter retry resets the original durable inbox delivery
   and re-runs normal consumer/authorization/revalidation rules; unknown executions are reconciled
   from receipts and cannot be forced to succeeded.

## Consequences

- The application trace remains complete and useful without any telemetry service.
- Reviewers can opt into a linked local trace and bounded metrics without a paid or external
  dependency.
- Telemetry is diagnostic only: no business decision depends on a span, metric or exporter.
- Images for the optional profile are tag-pinned and not part of the default dependency inventory;
  the core license check does not download them.
