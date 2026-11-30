import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  EvaluationDatasetsViewSchema,
  EvaluationDetailViewSchema,
  EvaluationStartRequestSchema,
  UuidSchema,
  type EvaluationDataset,
  type EvaluationDetailView,
  type EvaluationDatasetsView,
  type EvaluationRunListItem,
} from '@nexus/contracts';
import {
  listEvaluationDatasets,
  loadEvaluationDataset,
  runOfflineEvaluation,
} from '@nexus/application/evaluations/runner';
import {
  EvaluationBaselineError,
  type EvaluationRunSnapshot,
} from '@nexus/application/evaluations/baselines';
import { buildEvaluationReport } from '@nexus/application/evaluations/reports';
import type {
  EvaluationStore,
  StoredEvaluationRun,
} from '@nexus/db/repositories/evaluations';
import { ProblemException } from '../errors.js';
import {
  Roles,
  RolesGuard,
  SessionAuthGuard,
  SessionCsrfGuard,
  type RequestLike,
} from '../auth/guards.js';
import { NEXUS_EVALUATIONS } from './tokens.js';

export interface EvaluationsBundle {
  readonly store: EvaluationStore;
  readonly rootDir: string;
  readonly softwareRevision: string;
}

function requireBundle(bundle: EvaluationsBundle | null): EvaluationsBundle {
  if (!bundle) {
    throw new ProblemException(
      'DEPENDENCY_UNAVAILABLE',
      'The evaluation backend is not configured',
    );
  }
  return bundle;
}

function headerValue(request: RequestLike, name: string): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function requireIdempotencyKey(request: RequestLike): void {
  const key = headerValue(request, 'idempotency-key');
  if (key === undefined || !UuidSchema.safeParse(key).success) {
    throw new ProblemException(
      'VALIDATION_FAILED',
      'A UUID Idempotency-Key header is required',
    );
  }
}

function runItem(run: StoredEvaluationRun): EvaluationRunListItem {
  return {
    id: run.id,
    datasetVersion: run.summary.datasetVersion,
    datasetHash: run.summary.datasetHash,
    mode: run.summary.mode,
    status: run.summary.status,
    exitCode: run.summary.exitCode,
    cases: run.summary.cases,
    createdAt: run.createdAt,
  };
}

function detail(
  bundle: EvaluationsBundle,
  run: StoredEvaluationRun,
  results: Awaited<ReturnType<EvaluationStore['loadRun']>>,
  dataset: EvaluationDataset,
  datasetHash: string,
  baseline: EvaluationRunSnapshot | null,
): EvaluationDetailView {
  const report = buildEvaluationReport({
    dataset,
    datasetHash,
    runId: run.id,
    summary: run.summary,
    results: results?.results ?? [],
    baseline,
  });
  return EvaluationDetailViewSchema.parse({
    run: runItem(run),
    summary: run.summary,
    results: results?.results ?? [],
    report,
  });
}

@Controller('api/v1/evaluations')
export class EvaluationsController {
  constructor(@Inject(NEXUS_EVALUATIONS) private readonly bundle: EvaluationsBundle | null) {}

  @Get()
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async list(): Promise<EvaluationDatasetsView> {
    const bundle = requireBundle(this.bundle);
    const sandboxId = await bundle.store.activeSandboxId();
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    const runs = await bundle.store.listRuns({ sandboxId, limit: 50 });
    return EvaluationDatasetsViewSchema.parse({
      sandboxId,
      datasets: listEvaluationDatasets(bundle.rootDir),
      runs: runs.map(runItem),
    });
  }

  @Get(':runId')
  @UseGuards(SessionAuthGuard, RolesGuard)
  @Roles('admin')
  async read(
    @Param('runId') runId: string,
    @Query('baseline') baselineRunId?: string,
  ): Promise<EvaluationDetailView> {
    const bundle = requireBundle(this.bundle);
    if (!UuidSchema.safeParse(runId).success) {
      throw new ProblemException('VALIDATION_FAILED', 'runId must be a UUID');
    }
    const sandboxId = await bundle.store.activeSandboxId();
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    const stored = await bundle.store.loadRun({ sandboxId, runId });
    if (!stored) {
      throw new ProblemException('NOT_FOUND', 'The evaluation run does not exist in this sandbox');
    }
    let dataset: ReturnType<typeof loadEvaluationDataset>;
    try {
      dataset = loadEvaluationDataset(bundle.rootDir, stored.run.summary.datasetVersion);
    } catch (error) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error ? error.message : 'Evaluation dataset is unavailable',
      );
    }
    let baseline: EvaluationRunSnapshot | null = null;
    if (baselineRunId !== undefined && baselineRunId !== '') {
      if (!UuidSchema.safeParse(baselineRunId).success) {
        throw new ProblemException('VALIDATION_FAILED', 'baseline must be a UUID');
      }
      const baselineRun = await bundle.store.loadRun({
        sandboxId,
        runId: baselineRunId,
      });
      if (!baselineRun) {
        throw new ProblemException('NOT_FOUND', 'The baseline run does not exist');
      }
      baseline = {
        id: baselineRun.run.id,
        summary: baselineRun.run.summary,
        results: baselineRun.results,
      };
    }
    try {
      return detail(
        bundle,
        stored.run,
        stored,
        dataset.dataset,
        dataset.datasetHash,
        baseline,
      );
    } catch (error) {
      if (error instanceof EvaluationBaselineError) {
        throw new ProblemException('CONFLICT', error.message);
      }
      throw error;
    }
  }

  @Post()
  @UseGuards(SessionAuthGuard, SessionCsrfGuard, RolesGuard)
  @Roles('admin')
  async start(
    @Body() body: unknown,
    @Req() request: RequestLike,
  ): Promise<EvaluationDetailView> {
    if (!request.auth) {
      throw new ProblemException('UNAUTHENTICATED', 'Authentication is required');
    }
    requireIdempotencyKey(request);
    const parsed = EvaluationStartRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProblemException('VALIDATION_FAILED', 'datasetVersion is required');
    }
    const bundle = requireBundle(this.bundle);
    const sandboxId = await bundle.store.activeSandboxId();
    if (!sandboxId) {
      throw new ProblemException('DEPENDENCY_UNAVAILABLE', 'No active sandbox is available');
    }
    let loaded;
    try {
      loaded = loadEvaluationDataset(bundle.rootDir, parsed.data.datasetVersion);
    } catch (error) {
      throw new ProblemException(
        'VALIDATION_FAILED',
        error instanceof Error ? error.message : 'Unknown evaluation dataset',
      );
    }
    let outcome;
    try {
      outcome = await runOfflineEvaluation({
        rootDir: bundle.rootDir,
        dataset: loaded.dataset,
        datasetHash: loaded.datasetHash,
        softwareRevision: bundle.softwareRevision,
        environment: { node: process.version, platform: process.platform },
      });
    } catch (error) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        error instanceof Error ? error.message : 'Offline evaluation failed',
      );
    }
    const stored = await bundle.store.saveRun({
      sandboxId,
      summary: outcome.summary,
      results: outcome.results,
      runId: randomUUID(),
    });
    return detail(
      bundle,
      stored,
      { run: stored, results: outcome.results },
      loaded.dataset,
      loaded.datasetHash,
      null,
    );
  }
}
