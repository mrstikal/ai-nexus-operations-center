import { z } from 'zod';
import {
  CustomerTemplateIdSchema,
  DemoScenarioIdSchema,
  DemoTourIdSchema,
  DemoTourStepIdSchema,
  IsoUtcTimestampSchema,
  UuidSchema,
} from '@nexus/contracts';

/**
 * Per-tab, id-only progress for the demo tour player. The stored record never
 * contains server responses, roles, evidence text, input fields, receipts,
 * passwords, tokens or CSRF values.
 */
export const DEMO_TOUR_STORAGE_KEY = 'nexus.demoTour.v1';
export const DEMO_TOUR_STORAGE_MAX_BYTES = 16 * 1024;
export const DEMO_TOUR_MAX_STEPS = 12;

function uniqueStepArray() {
  return z
    .array(DemoTourStepIdSchema)
    .max(DEMO_TOUR_MAX_STEPS)
    .refine(
      (values) => new Set(values).size === values.length,
      'Stored demo tour step arrays must be unique',
    );
}

export const DemoTourBindingsSchema = z
  .object({
    scenarioId: DemoScenarioIdSchema.nullable(),
    launchId: UuidSchema.nullable(),
    caseId: UuidSchema.nullable(),
    documentId: UuidSchema.nullable(),
    runId: UuidSchema.nullable(),
    proposalId: UuidSchema.nullable(),
    actionRevisionId: UuidSchema.nullable(),
    customerTemplateId: CustomerTemplateIdSchema.nullable(),
  })
  .strict();
export type DemoTourBindings = z.infer<typeof DemoTourBindingsSchema>;

export const DemoTourStateSchema = z
  .object({
    version: z.literal(1),
    sandboxId: UuidSchema,
    tourId: DemoTourIdSchema,
    stepId: DemoTourStepIdSchema,
    visitedStepIds: uniqueStepArray(),
    manualDoneStepIds: uniqueStepArray(),
    bindings: DemoTourBindingsSchema,
    collapsed: z.boolean(),
    stage: z.enum(['playing', 'finished']),
    startedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type DemoTourState = z.infer<typeof DemoTourStateSchema>;

export type TourStorageReadOutcome =
  | 'valid'
  | 'absent'
  | 'invalid'
  | 'oversized'
  | 'unavailable';

export interface TourStorageRead {
  readonly state: DemoTourState | null;
  readonly outcome: TourStorageReadOutcome;
}

export interface TourStorageWrite {
  readonly ok: boolean;
  readonly outcome: 'saved' | 'oversized' | 'unavailable';
}

export function emptyTourBindings(): DemoTourBindings {
  return {
    scenarioId: null,
    launchId: null,
    caseId: null,
    documentId: null,
    runId: null,
    proposalId: null,
    actionRevisionId: null,
    customerTemplateId: null,
  };
}

/** Session storage is per tab; SSR and blocked storage return null safely. */
export function getSessionStorage(): Storage | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function readTourState(storage: Pick<Storage, 'getItem'> | null): TourStorageRead {
  if (storage === null) {
    return { state: null, outcome: 'unavailable' };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(DEMO_TOUR_STORAGE_KEY);
  } catch {
    return { state: null, outcome: 'unavailable' };
  }
  if (raw === null || raw === '') {
    return { state: null, outcome: 'absent' };
  }
  if (byteLength(raw) > DEMO_TOUR_STORAGE_MAX_BYTES) {
    return { state: null, outcome: 'oversized' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: null, outcome: 'invalid' };
  }
  const result = DemoTourStateSchema.safeParse(parsed);
  if (!result.success) {
    return { state: null, outcome: 'invalid' };
  }
  return { state: result.data, outcome: 'valid' };
}

export function writeTourState(
  storage: Pick<Storage, 'setItem'> | null,
  state: DemoTourState,
): TourStorageWrite {
  if (storage === null) {
    return { ok: false, outcome: 'unavailable' };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(state);
  } catch {
    return { ok: false, outcome: 'unavailable' };
  }
  if (byteLength(serialized) > DEMO_TOUR_STORAGE_MAX_BYTES) {
    return { ok: false, outcome: 'oversized' };
  }
  try {
    storage.setItem(DEMO_TOUR_STORAGE_KEY, serialized);
    return { ok: true, outcome: 'saved' };
  } catch {
    return { ok: false, outcome: 'unavailable' };
  }
}

export function clearTourState(storage: Pick<Storage, 'removeItem'> | null): void {
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(DEMO_TOUR_STORAGE_KEY);
  } catch {
    // A blocked storage cannot hide progress that was never persisted.
  }
}
