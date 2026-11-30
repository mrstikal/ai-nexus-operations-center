import {
  childContext,
  formatTraceparent,
  newRootContext,
  traceHeadersFrom,
  type TraceContext,
  type TraceHeaders,
} from './propagation.js';
import { MetricsRegistry, type MetricSample } from './metrics.js';

/**
 * Optional OpenTelemetry export. The business trace in PostgreSQL remains
 * authoritative; this adapter only adds bounded, redacted OTLP/JSON batches.
 * It is opt-in through a fixed configured endpoint (never a request/model
 * value), has a bounded queue, a per-flush timeout and never throws into a
 * business command or a test.
 */
export interface TelemetryConfig {
  readonly enabled: boolean;
  readonly serviceName: string;
  readonly endpoint: string | null;
  readonly timeoutMs: number;
  readonly maxQueue: number;
  readonly sampleRatio: number;
}

const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export function telemetryConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  defaults: { readonly serviceName: string },
): TelemetryConfig {
  const serviceName = SERVICE_NAME_PATTERN.test(defaults.serviceName)
    ? defaults.serviceName
    : 'nexus';
  const endpointValue = env['NEXUS_OTEL_ENDPOINT'];
  const disabled = env['NEXUS_OTEL_DISABLED'] === 'true';
  let endpoint: string | null = null;
  if (!disabled && typeof endpointValue === 'string' && endpointValue !== '') {
    try {
      const url = new URL(endpointValue);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        endpoint = url.toString().replace(/\/$/, '');
      }
    } catch {
      endpoint = null;
    }
  }
  const timeoutMs = Number(env['NEXUS_OTEL_TIMEOUT_MS'] ?? '2000');
  const maxQueue = Number(env['NEXUS_OTEL_MAX_QUEUE'] ?? '256');
  return {
    enabled: endpoint !== null,
    serviceName,
    endpoint,
    timeoutMs: Number.isInteger(timeoutMs) ? Math.min(Math.max(timeoutMs, 100), 10_000) : 2000,
    maxQueue: Number.isInteger(maxQueue) ? Math.min(Math.max(maxQueue, 16), 1024) : 256,
    sampleRatio: 1,
  };
}

export const TELEMETRY_ATTRIBUTE_KEYS = [
  'service',
  'correlationId',
  'intakeId',
  'publishId',
  'consumeId',
  'toolId',
  'modelId',
  'simulatorId',
  'runId',
  'step',
  'mode',
  'modelRole',
  'provider',
  'status',
  'errorClass',
  'httpMethod',
  'httpStatus',
] as const;
export type TelemetryAttributeKey = (typeof TELEMETRY_ATTRIBUTE_KEYS)[number];
export type TelemetryAttributes = Partial<
  Record<TelemetryAttributeKey, string | number | boolean | null>
>;

export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface SpanHandle {
  readonly context: TraceContext;
  end(attributes?: TelemetryAttributes): void;
}

export type TelemetryTransport = (
  url: string,
  body: string,
  signal: AbortSignal,
) => Promise<void>;

const MAX_SPAN_ATTRIBUTES = 16;

function cleanAttributes(input: TelemetryAttributes | undefined): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  if (!input) {
    return result;
  }
  let count = 0;
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (!(TELEMETRY_ATTRIBUTE_KEYS as readonly string[]).includes(key)) {
      throw new Error(`Telemetry attribute ${key} is not allowlisted`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`Telemetry attribute ${key} must be finite`);
    }
    if (typeof value === 'string' && (value.length > 200 || [...value].some((c) => {
      const code = c.charCodeAt(0);
      return code <= 31 || code === 127;
    }))) {
      throw new Error(`Telemetry attribute ${key} is not bounded`);
    }
    count += 1;
    if (count > MAX_SPAN_ATTRIBUTES) {
      throw new Error('Too many telemetry attributes');
    }
    result[key] = value;
  }
  return result;
}

function defaultTransport(url: string, body: string, signal: AbortSignal): Promise<void> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal,
    cache: 'no-store',
  }).then((response) => {
    if (!response.ok) {
      throw new Error(`Collector rejected the export with status ${response.status}`);
    }
  });
}

export class TelemetryRuntime {
  readonly #config: TelemetryConfig;
  readonly #transport: TelemetryTransport;
  readonly #spans: SpanRecord[] = [];
  readonly #metrics: MetricSample[] = [];
  readonly #now: () => number;
  readonly registry: MetricsRegistry;
  #dropped = 0;
  #flushInFlight: Promise<void> | null = null;
  #closed = false;

  constructor(
    config: TelemetryConfig,
    options: {
      readonly transport?: TelemetryTransport;
      readonly now?: () => number;
      readonly registry?: MetricsRegistry;
    } = {},
  ) {
    this.#config = config;
    this.#transport = options.transport ?? defaultTransport;
    this.#now = options.now ?? (() => Date.now());
    this.registry = options.registry ?? new MetricsRegistry();
  }

  get enabled(): boolean {
    return this.#config.enabled && !this.#closed;
  }

  get buffered(): number {
    return this.#spans.length + this.#metrics.length;
  }

  get dropped(): number {
    return this.#dropped;
  }

  startSpan(name: string, parent: TraceContext | null, attributes?: TelemetryAttributes): SpanHandle {
    if (!this.enabled) {
      return { context: newRootContext(), end: () => undefined };
    }
    const context = parent ? childContext(parent) : newRootContext();
    const start = this.#now();
    let ended = false;
    const handle: SpanHandle = {
      context,
      end: (endAttributes?: TelemetryAttributes) => {
        if (ended) {
          return;
        }
        ended = true;
        try {
          const record: SpanRecord = {
            traceId: context.traceId,
            spanId: context.spanId,
            parentSpanId: parent ? parent.spanId : null,
            name: name.slice(0, 100),
            startTimeUnixNano: `${start}000000`,
            endTimeUnixNano: `${this.#now()}000000`,
            attributes: {
              service: this.#config.serviceName,
              ...cleanAttributes(attributes),
              ...cleanAttributes(endAttributes),
            },
          };
          this.#enqueueSpan(record);
        } catch {
          this.#dropped += 1;
        }
      },
    };
    return handle;
  }

  /** Record the current registry values as one bounded metric batch. */
  recordMetrics(): void {
    if (!this.enabled) {
      return;
    }
    for (const sample of this.registry.snapshot()) {
      if (this.#metrics.length >= this.#config.maxQueue) {
        this.#dropped += 1;
        return;
      }
      this.#metrics.push(sample);
    }
  }

  async flush(): Promise<void> {
    if (!this.enabled || this.#flushInFlight !== null) {
      return this.#flushInFlight ?? Promise.resolve();
    }
    this.#flushInFlight = this.#flushInternal();
    try {
      await this.#flushInFlight;
    } finally {
      this.#flushInFlight = null;
    }
  }

  async #flushInternal(): Promise<void> {
    const spans = this.#spans.splice(0, this.#spans.length);
    const metrics = this.#metrics.splice(0, this.#metrics.length);
    if (spans.length === 0 && metrics.length === 0) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    try {
      if (spans.length > 0) {
        await this.#transport(
          `${this.#config.endpoint}/v1/traces`,
          JSON.stringify(otlpTracePayload(this.#config.serviceName, spans)),
          controller.signal,
        );
      }
      if (metrics.length > 0) {
        await this.#transport(
          `${this.#config.endpoint}/v1/metrics`,
          JSON.stringify(otlpMetricPayload(this.#config.serviceName, metrics)),
          controller.signal,
        );
      }
    } catch {
      this.#dropped += spans.length + metrics.length;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.#closed = true;
    this.#spans.splice(0, this.#spans.length);
    this.#metrics.splice(0, this.#metrics.length);
  }

  #enqueueSpan(record: SpanRecord): void {
    if (this.#spans.length + this.#metrics.length >= this.#config.maxQueue) {
      this.#dropped += 1;
      return;
    }
    this.#spans.push(record);
  }
}

export function otlpTracePayload(
  serviceName: string,
  spans: readonly SpanRecord[],
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
        },
        scopeSpans: [
          {
            scope: { name: 'nexus' },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: 1,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: Object.entries(span.attributes).map(([key, value]) => ({
                key,
                value:
                  typeof value === 'number'
                    ? { intValue: String(Math.trunc(value)) }
                    : typeof value === 'boolean'
                      ? { boolValue: value }
                      : { stringValue: value },
              })),
            })),
          },
        ],
      },
    ],
  };
}

export function otlpMetricPayload(
  serviceName: string,
  metrics: readonly MetricSample[],
): Record<string, unknown> {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
        },
        scopeMetrics: [
          {
            scope: { name: 'nexus' },
            metrics: metrics.map((metric) => metricPayload(metric)),
          },
        ],
      },
    ],
  };
}

export function otlpPayload(
  serviceName: string,
  spans: readonly SpanRecord[],
  metrics: readonly MetricSample[],
): Record<string, unknown> {
  return {
    ...otlpTracePayload(serviceName, spans),
    ...otlpMetricPayload(serviceName, metrics),
  };
}

function metricPayload(metric: MetricSample): Record<string, unknown> {
  const attributes = Object.entries(metric.labels).map(([key, value]) => ({
    key,
    value: { stringValue: value },
  }));
  const dataPoint =
    metric.kind === 'observe'
      ? {
          attributes,
          sum: Math.trunc(metric.value),
          count: String(metric.count),
        }
      : {
          attributes,
          asInt: String(Math.trunc(metric.value)),
        };
  if (metric.kind === 'counter') {
    return {
      name: metric.name,
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: [dataPoint],
      },
    };
  }
  if (metric.kind === 'observe') {
    return {
      name: metric.name,
      histogram: { dataPoints: [dataPoint] },
    };
  }
  return {
    name: metric.name,
    gauge: { dataPoints: [dataPoint] },
  };
}

export interface TelemetryHttpRequest {
  readonly method?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface TelemetryHttpResponse {
  statusCode?: number;
  on(event: 'finish', listener: () => void): void;
}

/**
 * Minimal HTTP telemetry middleware. It continues an incoming W3C context or
 * starts a root span, never records the URL path or user/case identifiers, and
 * ends the span when the response finishes.
 */
export function createHttpTelemetryMiddleware(
  runtime: TelemetryRuntime,
): (
  request: TelemetryHttpRequest,
  response: TelemetryHttpResponse,
  next: () => void,
) => void {
  return (request, response, next) => {
    if (!runtime.enabled) {
      next();
      return;
    }
    let headers: TraceHeaders;
    try {
      const traceparent = readHeader(request.headers, 'traceparent');
      const tracestate = readHeader(request.headers, 'tracestate');
      const correlation = readHeader(request.headers, 'x-nexus-correlation-id');
      headers = {
        traceparent: traceparent ?? null,
        tracestate: tracestate ?? null,
        correlationId: correlation ?? null,
      };
    } catch {
      headers = {};
    }
    const trace = traceHeadersFrom(headers);
    const span = runtime.startSpan('http.request', trace.context, {
      httpMethod: (request.method ?? 'GET').slice(0, 10),
      correlationId: trace.correlationId,
    });
    response.on('finish', () => {
      span.end({ httpStatus: response.statusCode ?? 0 });
      // Export opportunistically after the response is complete. The promise
      // is intentionally not awaited: a slow or down collector can only drop
      // this bounded batch, never delay or fail the business response.
      runtime.recordMetrics();
      void runtime.flush();
    });
    next();
  };
}

function readHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function traceparentForSpan(context: TraceContext): string {
  return formatTraceparent(context);
}
