export interface RetrievalRanking {
  readonly queryId: string;
  readonly ids: readonly string[];
}

export interface RetrievalLabel {
  readonly queryId: string;
  readonly relevantIds: readonly string[];
}

export interface RetrievalMetricResult {
  readonly queries: number;
  readonly recallAt1: number;
  readonly recallAt3: number;
  readonly recallAt6: number;
  readonly mrr: number;
}

function labelledQueries(
  rankings: readonly RetrievalRanking[],
  labels: readonly RetrievalLabel[],
): Array<{ ranking: RetrievalRanking; relevant: Set<string> }> {
  const byId = new Map(rankings.map((ranking) => [ranking.queryId, ranking]));
  const result: Array<{ ranking: RetrievalRanking; relevant: Set<string> }> = [];
  for (const label of labels) {
    const ranking = byId.get(label.queryId);
    if (!ranking || label.relevantIds.length === 0) {
      continue;
    }
    result.push({ ranking, relevant: new Set(label.relevantIds) });
  }
  return result;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function recallAt(
  rankings: readonly RetrievalRanking[],
  labels: readonly RetrievalLabel[],
  k: number,
): number {
  if (!Number.isInteger(k) || k < 1) {
    throw new RangeError('k must be a positive integer');
  }
  const pairs = labelledQueries(rankings, labels);
  return mean(
    pairs.map(({ ranking, relevant }) => {
      const top = ranking.ids.slice(0, k);
      const hits = top.filter((id) => relevant.has(id)).length;
      return hits / relevant.size;
    }),
  );
}

export function meanReciprocalRank(
  rankings: readonly RetrievalRanking[],
  labels: readonly RetrievalLabel[],
): number {
  const pairs = labelledQueries(rankings, labels);
  return mean(
    pairs.map(({ ranking, relevant }) => {
      const rank = ranking.ids.findIndex((id) => relevant.has(id));
      return rank < 0 ? 0 : 1 / (rank + 1);
    }),
  );
}

export function evaluateRetrieval(
  rankings: readonly RetrievalRanking[],
  labels: readonly RetrievalLabel[],
): RetrievalMetricResult {
  return {
    queries: labelledQueries(rankings, labels).length,
    recallAt1: recallAt(rankings, labels, 1),
    recallAt3: recallAt(rankings, labels, 3),
    recallAt6: recallAt(rankings, labels, 6),
    mrr: meanReciprocalRank(rankings, labels),
  };
}
