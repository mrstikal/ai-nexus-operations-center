import fs from 'node:fs';
import path from 'node:path';
import { HybridKnowledgeRetriever } from '@nexus/application/knowledge/hybrid-retriever';
import { LexicalKnowledgeRetriever } from '@nexus/application/knowledge/lexical-retriever';
import { KnowledgeEmbeddingBudgetError } from '@nexus/application/ports/knowledge';
import { evaluateRetrieval } from '@nexus/domain/evaluation/retrieval-metrics';

export const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

export function uuid(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

export function tokenize(text) {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function cosine(left, right) {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const l = left[index];
    const r = right[index];
    dot += l * r;
    leftNorm += l * l;
    rightNorm += r * r;
  }
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

export function loadRetrievalFixture(root, datasetName = 'retrieval-v1') {
  const dataset = JSON.parse(
    fs.readFileSync(
      path.join(root, 'fixtures/evaluations', `${datasetName}.json`),
      'utf8',
    ),
  );
  const embeddings = JSON.parse(
    fs.readFileSync(path.join(root, dataset.embeddingFixture), 'utf8'),
  );
  if (
    embeddings.space !== dataset.space ||
    embeddings.dimensions !== dataset.dimensions
  ) {
    throw new Error('The embedding fixture identity does not match the dataset');
  }
  return { dataset, embeddings };
}

export class FixtureStore {
  constructor(dataset, embeddings) {
    this.dataset = dataset;
    this.vectors = embeddings.vectors;
    this.generation = 1;
    this.rows = dataset.chunks.map((chunk, index) => ({
      id: chunk.id,
      documentVersionId: uuid(index + 1),
      policyBundleVersion: null,
      text: chunk.text,
      locator: {
        sourcePath: 'fixtures/knowledge/retrieval-v1.md',
        headingPath: [],
        startOffset: 0,
        endOffset: [...chunk.text].length,
      },
      evidenceId: uuid(100 + index),
      vectorKey: chunk.vectorKey,
    }));
  }

  async currentRetrievalGeneration() {
    return this.generation;
  }

  async activeIndexState() {
    return {
      generation: 1,
      space: this.dataset.space,
      model: this.dataset.model,
      dimensions: this.dataset.dimensions,
    };
  }

  async searchFts(input) {
    const queryTokens = new Set(tokenize(input.query));
    return this.rows
      .map((row) => {
        const chunkTokens = tokenize(row.text);
        const matches = chunkTokens.filter((token) => queryTokens.has(token)).length;
        return { row, score: matches };
      })
      .filter(({ score }) => score > 0)
      .sort((left, right) =>
        right.score === left.score
          ? left.row.id < right.row.id
            ? -1
            : 1
          : right.score - left.score,
      )
      .slice(0, input.limit)
      .map(({ row, score }) => ({ ...row, score }));
  }

  async searchVector(input) {
    return this.rows
      .map((row) => ({
        row,
        score: cosine(input.vector, this.vectors[row.vectorKey] ?? []),
      }))
      .sort((left, right) =>
        right.score === left.score
          ? left.row.id < right.row.id
            ? -1
            : 1
          : right.score - left.score,
      )
      .slice(0, input.limit)
      .map(({ row, score }) => ({ ...row, score }));
  }
}

export function createFixtureEmbedder(dataset, embeddings) {
  return {
    async embed(input) {
      const vectorKey = dataset.queries.find(
        (query) => query.text === input.texts[0],
      )?.vectorKey;
      const vector = vectorKey ? embeddings.vectors[vectorKey] : undefined;
      if (!vector) {
        throw new KnowledgeEmbeddingBudgetError('No replay embedding fixture');
      }
      return [
        {
          vector,
          space: embeddings.space,
          model: embeddings.model,
          dimensions: embeddings.dimensions,
        },
      ];
    },
  };
}

export async function evaluateFixture(root, datasetName = 'retrieval-v1') {
  const { dataset, embeddings } = loadRetrievalFixture(root, datasetName);
  const store = new FixtureStore(dataset, embeddings);
  const labels = dataset.queries.map((query) => ({
    queryId: query.id,
    relevantIds: query.relevantIds,
  }));
  const lexical = new LexicalKnowledgeRetriever({
    async getActiveSandbox() {
      return SANDBOX_ID;
    },
    async searchChunks(input) {
      return store.searchFts(input);
    },
  });
  const lexicalResults = [];
  for (const query of dataset.queries) {
    lexicalResults.push(
      await lexical.search({ sandboxId: SANDBOX_ID, query: query.text, limit: 6 }),
    );
  }
  const hybrid = new HybridKnowledgeRetriever(
    store,
    createFixtureEmbedder(dataset, embeddings),
    null,
    datasetName,
  );
  const hybridResults = [];
  for (const query of dataset.queries) {
    hybridResults.push(
      await hybrid.search({
        sandboxId: SANDBOX_ID,
        query: query.text,
        limit: 6,
        budgetAccountId: uuid(900),
        workflowRunId: null,
      }),
    );
  }
  const rankings = (results) =>
    results.map((result, index) => ({
      queryId: dataset.queries[index].id,
      ids: result.chunks.map((chunk) => chunk.id),
    }));
  return {
    dataset,
    embeddings,
    labels,
    lexicalResults,
    hybridResults,
    lexicalMetrics: evaluateRetrieval(rankings(lexicalResults), labels),
    hybridMetrics: evaluateRetrieval(rankings(hybridResults), labels),
  };
}
