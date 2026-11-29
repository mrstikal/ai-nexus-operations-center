#!/usr/bin/env node
// Generates the deterministic replay records for the F35 B demo invoice.
// The document intentionally omits the invoice number so the browser
// correction path is exercised. Run from the repository root:
//   node tools/generate-b-demo-fixtures.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const documentPath = path.join(
  root,
  'fixtures/documents/intake/invoice-3002-missing-number.txt',
);
const text = readFileSync(documentPath, 'utf8').replace(/\r\n?/g, '\n');
const find = (needle, from = 0) => {
  const start = text.indexOf(needle, from);
  if (start < 0) {
    throw new Error(`The demo invoice fixture is missing "${needle}"`);
  }
  return { start, end: start + needle.length };
};
const src = (needle, from = 0) => ({ page: 1, ...find(needle, from) });
const field = (name, value, source, status = 'extracted') => ({
  field: name,
  value,
  source,
  status,
});
const fields = [
  field('supplier_name', 'Nordic Peripherals AB', src('Nordic Peripherals AB')),
  field('purchase_order_number', 'PO-2026-1004', src('PO-2026-1004')),
  field('invoice_number', null, null, 'missing'),
  field('document_date', '2026-10-30', src('2026-10-30')),
  field('currency', 'EUR', src('EUR')),
  field('net_amount_minor', '1407000', src('1407000')),
  field('tax_amount_minor', '281400', src('281400')),
  field('gross_amount_minor', '1688400', src('1688400')),
  field('tax_rate_bps', '2000', src('2000')),
];
const sourceText = `--- page 1 ---\n${text}`;
const baseRequest = {
  capabilities: ['structured_json'],
  allowedToolNames: [],
  workflowRunId: null,
  budgetAccountId: null,
  stream: false,
};
const classify = {
  recordId: 'f35-classify-invoice-3002',
  request: {
    role: 'classify',
    ...baseRequest,
    messages: [{ role: 'user', content: [{ kind: 'text', text: sourceText }] }],
    outputSchemaId: 'document.classification.v1',
    maxOutputTokens: 800,
  },
  promptVersion:
    '02e614bf17bbede20723fb8072133ae3265666a6cde2676ab61c4c3617e162d3',
  configRevision: 'models-default-2026-11-26',
  schemaVersion: 1,
  route: { provider: 'replay', model: 'replay-v1' },
  outcome: {
    kind: 'success',
    output: { kind: 'invoice', evidenceIds: [], missingFields: ['invoice_number'] },
    recordedUsage: { inputTokens: 220, outputTokens: 16 },
  },
};
const extract = {
  recordId: 'f35-extract-invoice-3002',
  request: {
    role: 'extract',
    ...baseRequest,
    messages: [
      {
        role: 'user',
        content: [{ kind: 'text', text: `Document kind: invoice\n${sourceText}` }],
      },
    ],
    outputSchemaId: 'document.extraction.v1',
    maxOutputTokens: 2000,
  },
  promptVersion:
    'a4333cfb9c62fd1e6dd9f8c24e345355af134a44f9d829c487f7b92897944133',
  configRevision: 'models-default-2026-11-26',
  schemaVersion: 1,
  route: { provider: 'replay', model: 'replay-v1' },
  outcome: {
    kind: 'success',
    output: { kind: 'invoice', fields },
    recordedUsage: { inputTokens: 320, outputTokens: 160 },
  },
};
const outputDirectory = path.join(root, 'fixtures/replay/v1/extraction');
writeFileSync(
  path.join(outputDirectory, 'f35-invoice-3002-classify.json'),
  `${JSON.stringify(classify, null, 2)}\n`,
);
writeFileSync(
  path.join(outputDirectory, 'f35-invoice-3002-extract.json'),
  `${JSON.stringify(extract, null, 2)}\n`,
);
console.log('Generated F35 B replay records');
