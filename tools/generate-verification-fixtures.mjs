// Generates the checked-in replay records for the F28 independent reviewer.
// The request is produced by the same buildReviewRequest used at runtime, so a
// changed reviewer payload or prompt cannot silently reuse an old verdict.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReviewRequest } from '@nexus/application/verification/independent-review';
import { verifyPromptV1 } from '@nexus/ai/prompts';
import { replayKeyFor } from '@nexus/ai/replay';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const outputDir = path.join(root, 'fixtures/replay/v1/verification');
const promptVersion = createHash('sha256')
  .update(verifyPromptV1.instructions, 'utf8')
  .digest('hex');
const configRevision = 'models-default-2026-11-26';
const route = { provider: 'replay', model: 'replay-v1' };

const calculation = {
  ruleVersion: 'supply-v1',
  inputHash: 'a'.repeat(64),
  resultHash: 'b'.repeat(64),
  noProcurementRequired: false,
  infeasible: false,
  waitingOption: { feasible: false, revisedArrivalAt: null },
  shortages: [],
  optionSets: [],
};

function input(recommendation) {
  return {
    sandboxId: '00000000-0000-4000-8000-000000000001',
    caseId: '00000000-0000-4000-8000-000000000010',
    runId: '00000000-0000-4000-8000-000000000020',
    budgetAccountId: '00000000-0000-4000-8000-000000000030',
    workflowRunId: null,
    recommendationEvidenceId: '00000000-0000-4000-8000-000000000040',
    calculationEvidenceId: '00000000-0000-4000-8000-000000000050',
    recommendation,
    calculation,
    policyTexts: ['Purchases above EUR 500 require finance approval.'],
    documentFields: {
      supplier_name: 'Baltic Components OU',
      purchase_order_number: 'PO-2026-1001',
    },
    allowedEvidenceIds: [
      '00000000-0000-4000-8000-000000000040',
      '00000000-0000-4000-8000-000000000050',
    ],
  };
}

const baseRecommendation = {
  recommendedOptionId: 'option-1',
  optionIds: ['option-1'],
  claims: [],
  draft: {
    recipientKind: 'customer',
    subject: 'Delivery update',
    body: 'We are updating your delivery schedule.',
  },
  findings: [{ kind: 'interpretation', text: 'The plan covers the shortage.' }],
  uncertainties: [],
  missingFields: [],
};

const fixtures = [
  {
    recordId: 'verification-supported',
    input: input(baseRecommendation),
    output: { verdict: 'supported', findings: [], missingFields: [] },
  },
  {
    recordId: 'verification-disputed',
    input: input({
      ...baseRecommendation,
      findings: [
        {
          kind: 'interpretation',
          text: 'The selected arrival may miss the second deadline.',
        },
      ],
    }),
    output: {
      verdict: 'disputed',
      findings: [
        {
          code: 'DELIVERY_INTERPRETATION',
          evidenceIds: ['00000000-0000-4000-8000-000000000050'],
          message: 'The arrival interpretation conflicts with the deadline.',
        },
      ],
      missingFields: [],
    },
  },
  {
    recordId: 'verification-insufficient',
    input: input({
      ...baseRecommendation,
      uncertainties: ['The revised quantity is not confirmed.'],
    }),
    output: {
      verdict: 'insufficient',
      findings: [
        {
          code: 'MISSING_EVIDENCE',
          evidenceIds: [],
          message: 'The revised quantity has no authoritative source.',
        },
      ],
      missingFields: ['revised_quantity'],
    },
  },
];

fs.mkdirSync(outputDir, { recursive: true });
const recordFiles = [];
const keys = new Set();
for (const fixture of fixtures) {
  const request = buildReviewRequest(fixture.input);
  const key = replayKeyFor(request, {
    promptVersion,
    configRevision,
    schemaVersion: 1,
    route,
  });
  if (keys.has(key)) {
    throw new Error(`Duplicate verification replay key for ${fixture.recordId}`);
  }
  keys.add(key);
  const record = {
    recordId: fixture.recordId,
    request,
    promptVersion,
    configRevision,
    schemaVersion: 1,
    route,
    outcome: {
      kind: 'success',
      output: fixture.output,
      recordedUsage: { inputTokens: 400, outputTokens: 80 },
    },
  };
  const file = `${fixture.recordId.replace('verification-', '')}.json`;
  fs.writeFileSync(
    path.join(outputDir, file),
    `${JSON.stringify(record, null, 2)}\n`,
    'utf8',
  );
  recordFiles.push(`verification/${file}`);
}
console.log(JSON.stringify({ promptVersion, recordFiles }, null, 2));
