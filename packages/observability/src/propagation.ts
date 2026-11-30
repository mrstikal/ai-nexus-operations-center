import { randomBytes } from 'node:crypto';

/**
 * W3C Trace Context helpers. The format follows the traceparent recommendation:
 * version `00`, a 32-hex trace id, a 16-hex parent span id and 2-hex flags.
 * All-zero identifiers are invalid. Values are bounded and never treated as
 * authority: a forged trace context only affects diagnostics.
 */
export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly flags: string;
  readonly tracestate: string | null;
}

export interface TraceHeaders {
  readonly traceparent?: string | null;
  readonly tracestate?: string | null;
  readonly correlationId?: string | null;
}

const TRACEPARENT_PATTERN = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/;
const TRACESTATE_PATTERN = /^[A-Za-z0-9_@:./-]{1,512}$/;
const TRACE_ID_ZERO = '00000000000000000000000000000000';
const SPAN_ID_ZERO = '0000000000000000';

export function randomTraceId(): string {
  let value = randomBytes(16).toString('hex');
  if (value === TRACE_ID_ZERO) {
    value = '1'.padStart(32, '0');
  }
  return value;
}

export function randomSpanId(): string {
  let value = randomBytes(8).toString('hex');
  if (value === SPAN_ID_ZERO) {
    value = '1'.padStart(16, '0');
  }
  return value;
}

export function parseTraceparent(value: unknown): TraceContext | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = TRACEPARENT_PATTERN.exec(value.trim().toLowerCase());
  if (!match) {
    return null;
  }
  const [, traceId, spanId, flags] = match;
  if (traceId === TRACE_ID_ZERO || spanId === SPAN_ID_ZERO) {
    return null;
  }
  return { traceId: traceId!, spanId: spanId!, flags: flags!, tracestate: null };
}

export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.flags}`;
}

export function childContext(parent: TraceContext): TraceContext {
  return {
    traceId: parent.traceId,
    spanId: randomSpanId(),
    flags: parent.flags,
    tracestate: parent.tracestate,
  };
}

export function newRootContext(): TraceContext {
  return {
    traceId: randomTraceId(),
    spanId: randomSpanId(),
    flags: '01',
    tracestate: null,
  };
}

/**
 * Extract a bounded W3C context from REST or broker headers. A correlation id
 * stays available separately when no traceparent was supplied.
 */
export function traceHeadersFrom(input: TraceHeaders): {
  readonly context: TraceContext | null;
  readonly correlationId: string | null;
} {
  const context = parseTraceparent(input.traceparent);
  if (context) {
    const tracestate =
      typeof input.tracestate === 'string' && TRACESTATE_PATTERN.test(input.tracestate)
        ? input.tracestate
        : null;
    return { context: { ...context, tracestate }, correlationId: normalizeCorrelation(input.correlationId) };
  }
  return { context: null, correlationId: normalizeCorrelation(input.correlationId) };
}

function normalizeCorrelation(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(trimmed) ? trimmed : null;
}

/**
 * Deterministic trace context for an asynchronous event. The same event id
 * always yields the same trace id, so publisher and consumer spans can be
 * linked without persisting telemetry state in the business database.
 */
export function contextForEvent(eventId: string, spanId: string): TraceContext | null {
  const normalized = eventId.replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (normalized.length < 32) {
    return null;
  }
  const traceId = normalized.slice(0, 32);
  if (traceId === TRACE_ID_ZERO || !/^[a-f0-9]{16}$/.test(spanId)) {
    return null;
  }
  return { traceId, spanId, flags: '01', tracestate: null };
}
