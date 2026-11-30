import type { StorageStatus } from '@nexus/contracts';
import { blobAdmissionBytesFromEnv } from '../documents/admission.js';

export interface StorageStatusStore {
  storageStatus(input: {
    readonly admissionCapBytes: number;
    readonly rawBlobCutoff: string;
    readonly diagnosticCutoff: string;
    readonly rawBlobRetentionDays: number;
    readonly diagnosticRetentionDays: number;
    readonly holdLimit: number;
    readonly runLimit: number;
  }): Promise<StorageStatus>;
}

export interface StorageStatusPolicy {
  readonly rawBlobRetentionDays: number;
  readonly diagnosticRetentionDays: number;
}

export function retentionPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StorageStatusPolicy {
  const parse = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') {
      return fallback;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > 3650) {
      throw new Error(`${name} must be an integer between 1 and 3650 days`);
    }
    return value;
  };
  return {
    rawBlobRetentionDays: parse('NEXUS_RETENTION_RAW_BLOB_DAYS', 30),
    diagnosticRetentionDays: parse('NEXUS_RETENTION_DIAGNOSTIC_DAYS', 30),
  };
}

export function retentionCutoffs(
  policy: StorageStatusPolicy,
  now: Date = new Date(),
): { rawBlobCutoff: string; diagnosticCutoff: string } {
  const daysAgo = (days: number) =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  return {
    rawBlobCutoff: daysAgo(policy.rawBlobRetentionDays),
    diagnosticCutoff: daysAgo(policy.diagnosticRetentionDays),
  };
}

export class DiskUsageService {
  constructor(
    private readonly store: StorageStatusStore,
    private readonly policy: StorageStatusPolicy,
    private readonly admissionCapBytes: number = blobAdmissionBytesFromEnv(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async status(): Promise<StorageStatus> {
    const cutoffs = retentionCutoffs(this.policy, this.now());
    return this.store.storageStatus({
      admissionCapBytes: this.admissionCapBytes,
      rawBlobCutoff: cutoffs.rawBlobCutoff,
      diagnosticCutoff: cutoffs.diagnosticCutoff,
      rawBlobRetentionDays: this.policy.rawBlobRetentionDays,
      diagnosticRetentionDays: this.policy.diagnosticRetentionDays,
      holdLimit: 100,
      runLimit: 10,
    });
  }
}
