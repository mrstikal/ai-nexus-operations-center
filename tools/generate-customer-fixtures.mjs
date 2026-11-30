#!/usr/bin/env node
/**
 * Regenerates the scenario-C response replay records from the checked-in
 * scenario inputs. The prompt identity is resolved from the real prompt
 * registry, so a prompt change intentionally makes every record stale instead
 * of silently reusing an unrelated output.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCustomerClaims,
  buildCustomerResponseMessages,
} from '../packages/application/dist/scenarios/customer/response.js';
import { buildCustomerReviewMessages } from '../packages/application/dist/verification/customer-review.js';
import { resolvePrompt } from '../packages/ai/dist/prompts/index.js';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const directory = path.join(root, 'fixtures/replay/v1/customer');
const scenarios = JSON.parse(
  readFileSync(path.join(directory, 'scenarios.json'), 'utf8'),
);
const writePrompt = resolvePrompt('write', 'v1');
const verifyPrompt = resolvePrompt('verify', 'v1');
if (writePrompt === null || verifyPrompt === null) {
  throw new Error('The write/verify v1 prompts are not registered');
}

function record(input) {
  return {
    recordId: input.recordId,
    request: input.request,
    promptVersion: input.promptVersion,
    configRevision: 'models-default-2026-11-26',
    schemaVersion: 1,
    route: { provider: 'replay', model: 'replay-v1' },
    outcome: {
      kind: 'success',
      output: input.output,
      recordedUsage: { inputTokens: 320, outputTokens: 48 },
    },
  };
}

for (const scenario of scenarios.scenarios) {
  const artifact = scenario.artifact;
  const claims = buildCustomerClaims(artifact);
  const writeRequest = {
    role: 'write',
    capabilities: ['structured_json'],
    messages: buildCustomerResponseMessages({
      artifact,
      claims,
      policyTexts: scenarios.policyExcerpts ?? [],
    }),
    outputSchemaId: 'customer.response_draft.v1',
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId: null,
    maxOutputTokens: 800,
    stream: false,
  };
  writeFileSync(
    path.join(directory, `response-${scenario.scenarioId}.json`),
    `${JSON.stringify(
      record({
        recordId: `customer-${scenario.scenarioId}`,
        request: writeRequest,
        promptVersion: writePrompt.contentHash,
        output: scenario.draft,
      }),
      null,
      2,
    )}\n`,
  );
  const reviewRequest = {
    role: 'verify',
    capabilities: ['structured_json'],
    messages: buildCustomerReviewMessages({ artifact, draft: scenario.draft }),
    outputSchemaId: 'verification.review.v1',
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId: null,
    maxOutputTokens: 600,
    stream: false,
  };
  writeFileSync(
    path.join(directory, `review-${scenario.scenarioId}.json`),
    `${JSON.stringify(
      record({
        recordId: `customer-review-${scenario.scenarioId}`,
        request: reviewRequest,
        promptVersion: verifyPrompt.contentHash,
        output: { verdict: 'supported', findings: [], missingFields: [] },
      }),
      null,
      2,
    )}\n`,
  );
}
console.log(`Wrote ${scenarios.scenarios.length * 2} customer replay records`);
