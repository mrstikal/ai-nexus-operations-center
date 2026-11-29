// Generates the deterministic F27 replay embedding fixture and the labeled
// retrieval dataset. Replay vectors use their own replay-fixture-1536-v1 space;
// they are synthetic topic vectors, not live OpenAI embeddings.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dimensions = 1536;
const space = 'replay-fixture-1536-v1';
const topics = ['supply', 'invoice', 'customer', 'return', 'address', 'general'];

function topicVector(topic) {
  const vector = new Array(dimensions).fill(0);
  vector[topics.indexOf(topic)] = 1;
  return vector;
}

const chunks = [
  {
    id: 'chunk-supply',
    text: 'Supplier delay escalation: contact the approved source and compare alternative procurement options.',
    vectorKey: 'chunk-supply',
    topic: 'supply',
  },
  {
    id: 'chunk-invoice',
    text: 'Invoice reconciliation: compare the purchase order price and received quantities.',
    vectorKey: 'chunk-invoice',
    topic: 'invoice',
  },
  {
    id: 'chunk-customer',
    text: 'Customer delivery inquiry: check the order status and the promised delivery date.',
    vectorKey: 'chunk-customer',
    topic: 'customer',
  },
  {
    id: 'chunk-return',
    text: 'Return authorization: the item must be within thirty days of delivery.',
    vectorKey: 'chunk-return',
    topic: 'return',
  },
  {
    id: 'chunk-address',
    text: 'Address correction before dispatch: validate the postal address.',
    vectorKey: 'chunk-address',
    topic: 'address',
  },
  {
    id: 'chunk-general',
    text: 'General operations guidance for the Northstar workbench.',
    vectorKey: 'chunk-general',
    topic: 'general',
  },
];

const queries = [
  {
    id: 'q-synonym',
    text: 'vendor shipment late',
    vectorKey: 'q-synonym',
    topic: 'supply',
    relevantIds: ['chunk-supply'],
  },
  {
    id: 'q-invoice-synonym',
    text: 'billing document mismatch',
    vectorKey: 'q-invoice-synonym',
    topic: 'invoice',
    relevantIds: ['chunk-invoice'],
  },
  {
    id: 'q-return-synonym',
    text: 'merchandise refund window',
    vectorKey: 'q-return-synonym',
    topic: 'return',
    relevantIds: ['chunk-return'],
  },
  {
    id: 'q-lexical',
    text: 'purchase order price',
    vectorKey: 'q-lexical',
    topic: 'invoice',
    relevantIds: ['chunk-invoice'],
  },
];

const vectors = {};
for (const chunk of chunks) {
  vectors[chunk.vectorKey] = topicVector(chunk.topic);
}
for (const query of queries) {
  vectors[query.vectorKey] = topicVector(query.topic);
}

const embeddingsDir = path.join(root, 'fixtures/replay/v1/embeddings');
const evaluationsDir = path.join(root, 'fixtures/evaluations');
await mkdir(embeddingsDir, { recursive: true });
await mkdir(evaluationsDir, { recursive: true });
await writeFile(
  path.join(embeddingsDir, 'retrieval-v1.json'),
  `${JSON.stringify({ version: 'replay-fixture-1536-v1', space, model: space, dimensions, vectors }, null, 2)}\n`,
);
await writeFile(
  path.join(evaluationsDir, 'retrieval-v1.json'),
  `${JSON.stringify(
    {
      version: 'retrieval-v1',
      space,
      model: space,
      dimensions,
      embeddingFixture: 'fixtures/replay/v1/embeddings/retrieval-v1.json',
      chunks: chunks.map(({ id, text, vectorKey }) => ({ id, text, vectorKey })),
      queries: queries.map(({ id, text, vectorKey, relevantIds }) => ({
        id,
        text,
        vectorKey,
        relevantIds,
      })),
    },
    null,
    2,
  )}\n`,
);
console.log('F27 retrieval fixtures written');
