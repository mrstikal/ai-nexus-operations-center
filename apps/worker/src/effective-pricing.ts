import path from 'node:path';
import { loadPricingSnapshot, parsePricingSnapshot, type PricingSnapshot } from '@nexus/ai/openrouter';
import { createModelCatalogStore } from '@nexus/db/repositories/model-catalog';
import type { NexusDb } from '@nexus/db/connection';

/**
 * Resolve the same effective catalog a model revision was built and validated
 * against: the newest reviewed admin import for the sandbox, or the checked-in
 * offline snapshot when no import exists. Worker consumers must not resolve an
 * imported embed model from the checked-in file.
 */
export async function loadEffectivePricingSnapshot(
  db: NexusDb,
  sandboxId: string,
  fallbackPath?: string,
): Promise<PricingSnapshot> {
  const record = await createModelCatalogStore(db).latestForSandbox(sandboxId);
  if (record !== null) {
    return parsePricingSnapshot(record.payload);
  }
  return loadPricingSnapshot(
    fallbackPath ?? path.resolve('config/pricing.snapshot.json'),
  );
}
