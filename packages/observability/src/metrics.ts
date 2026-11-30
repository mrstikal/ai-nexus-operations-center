/**
 * Bounded in-process metrics. Metric names and label keys are a closed
 * allowlist, label values are short lowercase tokens, and the series count is
 * capped. This prevents user/case/document identifiers from becoming metric
 * dimensions and prevents an unbounded map from acting as a memory leak.
 */
export const METRIC_DEFINITIONS = {
  'nexus.failures.dead_letters': { kind: 'gauge', labels: [] },
  'nexus.failures.unknown_executions': { kind: 'gauge', labels: [] },
  'nexus.broker.dead_letters.total': { kind: 'counter', labels: [] },
  'nexus.outbox.pending': { kind: 'gauge', labels: [] },
  'nexus.outbox.oldest_age_ms': { kind: 'gauge', labels: [] },
  'nexus.budget.rejections.total': { kind: 'counter', labels: ['reason'] },
  'nexus.model.calls.total': { kind: 'counter', labels: ['role', 'mode'] },
  'nexus.model.latency_ms': { kind: 'observe', labels: ['role', 'mode'] },
  'nexus.model.tokens.total': { kind: 'counter', labels: ['kind'] },
  'nexus.model.cost_microusd.total': { kind: 'counter', labels: ['basis'] },
  'nexus.pool.in_flight': { kind: 'gauge', labels: ['pool'] },
  'nexus.telemetry.dropped.total': { kind: 'counter', labels: [] },
} as const;

export type MetricName = keyof typeof METRIC_DEFINITIONS;
export type MetricKind = 'counter' | 'gauge' | 'observe';

export interface MetricSample {
  readonly name: MetricName;
  readonly kind: MetricKind;
  readonly labels: Readonly<Record<string, string>>;
  /** Counter/gauge value or observation sum for `observe`. */
  readonly value: number;
  /** Observation count for `observe`; zero for counter/gauge. */
  readonly count: number;
}

export class MetricError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetricError';
  }
}

const MAX_SERIES = 200;
const LABEL_VALUE_PATTERN = /^[a-z][a-z0-9_.-]{0,39}$/;

interface Series {
  name: MetricName;
  labels: Record<string, string>;
  value: number;
  count: number;
  lastUpdated: number;
}

export class MetricsRegistry {
  readonly #series = new Map<string, Series>();
  #dropped = 0;

  constructor(private readonly maxSeries = MAX_SERIES) {}

  increment(name: MetricName, labels: Record<string, string> = {}, amount = 1): void {
    this.#apply(name, labels, 'counter', (current) => {
      const next = current.value + amount;
      if (!Number.isFinite(next) || next < 0) {
        throw new MetricError(`Metric ${name} counter overflow`);
      }
      return { value: next, count: current.count };
    });
  }

  set(name: MetricName, labels: Record<string, string>, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new MetricError(`Metric ${name} value must be a non-negative finite number`);
    }
    this.#apply(name, labels, 'gauge', () => ({ value, count: 0 }));
  }

  observe(name: MetricName, labels: Record<string, string>, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new MetricError(`Metric ${name} observation must be a non-negative finite number`);
    }
    this.#apply(name, labels, 'observe', (current) => ({
      value: current.value + value,
      count: current.count + 1,
    }));
  }

  /** A metric series that overflowed the cap is surfaced, never silently lost. */
  get droppedSeries(): number {
    return this.#dropped;
  }

  snapshot(): MetricSample[] {
    const samples: MetricSample[] = [];
    for (const series of this.#series.values()) {
      samples.push({
        name: series.name,
        kind: METRIC_DEFINITIONS[series.name].kind,
        labels: { ...series.labels },
        value: series.value,
        count: series.count,
      });
    }
    samples.sort((left, right) => {
      if (left.name !== right.name) {
        return left.name < right.name ? -1 : 1;
      }
      return seriesKey(left.name, left.labels) < seriesKey(right.name, right.labels) ? -1 : 1;
    });
    return samples;
  }

  reset(): void {
    this.#series.clear();
    this.#dropped = 0;
  }

  #apply(
    name: MetricName,
    labels: Record<string, string>,
    expectedKind: MetricKind,
    update: (current: Series) => { readonly value: number; readonly count: number },
  ): void {
    const definition = METRIC_DEFINITIONS[name];
    if (!definition) {
      throw new MetricError(`Unknown metric ${String(name)}`);
    }
    if (definition.kind !== expectedKind) {
      throw new MetricError(`Metric ${name} is not a ${expectedKind}`);
    }
    const expectedLabels = [...definition.labels].sort();
    const actualLabels = Object.keys(labels).sort();
    if (
      expectedLabels.length !== actualLabels.length ||
      expectedLabels.some((label, index) => label !== actualLabels[index])
    ) {
      throw new MetricError(`Metric ${name} labels do not match the allowlist`);
    }
    const boundedLabels: Record<string, string> = {};
    for (const [key, value] of Object.entries(labels)) {
      if (!LABEL_VALUE_PATTERN.test(value)) {
        throw new MetricError(`Metric ${name} label ${key} has an invalid bounded value`);
      }
      boundedLabels[key] = value;
    }
    const key = seriesKey(name, boundedLabels);
    const existing = this.#series.get(key);
    if (existing) {
      const next = update(existing);
      existing.value = next.value;
      existing.count = next.count;
      existing.lastUpdated = Date.now();
      return;
    }
    if (this.#series.size >= this.maxSeries) {
      this.#dropped += 1;
      this.#incrementDropped();
      return;
    }
    const created: Series = {
      name,
      labels: boundedLabels,
      value: 0,
      count: 0,
      lastUpdated: Date.now(),
    };
    const next = update(created);
    created.value = next.value;
    created.count = next.count;
    this.#series.set(key, created);
  }

  #incrementDropped(): void {
    const key = seriesKey('nexus.telemetry.dropped.total', {});
    const existing = this.#series.get(key);
    if (existing) {
      existing.value += 1;
      existing.lastUpdated = Date.now();
    } else if (this.#series.size < this.maxSeries) {
      this.#series.set(key, {
        name: 'nexus.telemetry.dropped.total',
        labels: {},
        value: 1,
        count: 0,
        lastUpdated: Date.now(),
      });
    }
  }
}

function seriesKey(name: string, labels: Readonly<Record<string, string>>): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`);
  return `${name}|${parts.join(',')}`;
}

/**
 * Process-wide registry shared by the HTTP telemetry runtime and the surfaces
 * that maintain failure counts. Keeping one registry means a metric updated by
 * an admin read is visible to the next opt-in OTLP export. Tests construct
 * isolated registries instead of using this instance.
 */
export const processMetrics = new MetricsRegistry();
