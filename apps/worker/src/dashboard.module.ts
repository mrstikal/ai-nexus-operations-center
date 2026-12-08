import path from 'node:path';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { loadGatewayLimits } from '@nexus/ai/router';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import {
  DashboardBriefingProcessor,
  BriefingGenerationError,
  ReplayBriefingGenerator,
  briefingGenerationKind,
  type BriefingGenerator,
  type BriefingGeneratorInput,
} from '@nexus/application/dashboard/briefing';
import type { ModelGatewayPort } from '@nexus/application/ports/model-gateway';
import {
  DashboardBriefingV1Schema,
  type DashboardSnapshot,
  type GatewayRequest,
} from '@nexus/contracts';
import { canonicalizeJson } from '@nexus/domain/canonical-json';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { PinnedWorkerGateway } from './model-runtime.js';
import { createDashboardStore } from '@nexus/db/repositories/dashboard';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';

function buildBriefingRequest(
  snapshot: DashboardSnapshot,
  budgetAccountId: string,
): GatewayRequest {
  const text = [
    'DASHBOARD_SNAPSHOT_JSON',
    canonicalizeJson(snapshot as unknown as Record<string, unknown>).slice(0, 16_000),
    '',
    'BRIEFING_RULES',
    'Write one to eight short briefing sections using only the supplied snapshot.',
    'Use only numbers from metric values; never estimate, annualize or invent a number.',
    'Set metricKeys to existing snapshot metric keys and caseIds to existing case IDs.',
    'Distinguish replay zero spend from live settled/estimated cost and uncertain reservations.',
    'Do not claim savings, predictions or business results that are not in the snapshot.',
  ].join('\n');
  return {
    role: 'write',
    capabilities: ['structured_json'],
    messages: [{ role: 'user', content: [{ kind: 'text', text }] }],
    outputSchemaId: 'dashboard.briefing.v1',
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId,
    maxOutputTokens: 1200,
    stream: false,
  };
}

export class LiveBriefingGenerator implements BriefingGenerator {
  readonly requiresBudget = true;

  constructor(
    private readonly createGateway: () => ModelGatewayPort,
  ) {}

  async generate(input: BriefingGeneratorInput) {
    if (input.budgetAccountId === null) {
      throw new BriefingGenerationError(
        'BUDGET_UNAVAILABLE',
        'A briefing budget account is required',
      );
    }
    if (input.executionContext === null || input.executionContext.mode !== 'live') {
      throw new BriefingGenerationError(
        'BRIEFING_ADMISSION_MISSING',
        'A live briefing requires an admitted execution context',
      );
    }
    const result = await this.createGateway().invoke(
      buildBriefingRequest(input.snapshot, input.budgetAccountId),
      { admissionId: input.executionContext.admissionId },
    );
    if (!result.ok) {
      throw new BriefingGenerationError(
        `BRIEFING_${result.code}`,
        result.message,
      );
    }
    const parsed = DashboardBriefingV1Schema.safeParse(result.output);
    if (!parsed.success) {
      throw new BriefingGenerationError(
        'INVALID_BRIEFING_OUTPUT',
        'The briefing model output did not match its contract',
      );
    }
    return {
      sections: parsed.data.sections,
      usage: result.usage,
      attribution: result.attribution ?? null,
      cost: result.cost ?? {
        amountMicrousd: '0',
        basis: 'estimated' as const,
      },
    };
  }
}

/**
 * F87 admitted-context dispatch. The stored pin decides the generator; the
 * process-wide runtime mode (`isLive()`) is never consulted. Legacy briefings
 * without a context stay deterministic replay.
 */
export class AdmittedBriefingGenerator implements BriefingGenerator {
  readonly requiresBudget: boolean;

  constructor(
    private readonly live: LiveBriefingGenerator,
    private readonly replay: BriefingGenerator = new ReplayBriefingGenerator(),
    private readonly kind: typeof briefingGenerationKind = briefingGenerationKind,
  ) {
    // Replay briefings still record a zero-cost ledger call through their own
    // budget account, so the account is created for both admitted kinds.
    this.requiresBudget = true;
  }

  async generate(input: BriefingGeneratorInput) {
    return this.kind(input.executionContext) === 'live'
      ? this.live.generate(input)
      : this.replay.generate(input);
  }
}

@Injectable()
export class DashboardBriefingRuntime implements OnModuleInit, OnModuleDestroy {
  #running = false;
  #loop: Promise<void> | null = null;
  #stopSignal: Promise<void>;
  #stopResolve: (() => void) | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  constructor() {
    this.#stopSignal = new Promise<void>((resolve) => {
      this.#stopResolve = resolve;
    });
  }

  async onModuleInit(): Promise<void> {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    try {
      const limits = loadGatewayLimits(path.resolve('config/limits.json'));
      const db = createNexusDb(pool);
      const ledger = createModelCallLedger(db);
      const replay = loadReplayManifest(
        path.resolve('fixtures/replay/v1/manifest.json'),
      ).adapter;
      const gateway = new PinnedWorkerGateway(db, {
        limits,
        ledger,
        replay,
        caps: new RunModelCaps({
          maxPhysicalAttempts: 2,
          maxToolRounds: 1,
          maxToolCalls: 1,
        }),
      });
      const createGateway = () => gateway;
      const processor = new DashboardBriefingProcessor(
        createDashboardStore(db),
      );
      const generator: BriefingGenerator = new AdmittedBriefingGenerator(
        new LiveBriefingGenerator(createGateway),
      );
      this.#pool = pool;
      this.#running = true;
      this.#loop = this.#run(processor, generator);
    } catch {
      this.#pool = pool;
      this.#running = false;
    }
  }

  async #run(
    processor: DashboardBriefingProcessor,
    generator: BriefingGenerator,
  ): Promise<void> {
    while (this.#running) {
      try {
        const processed = await processor.processNext(generator);
        if (!processed) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
            this.#stopSignal,
          ]);
        }
      } catch {
        await Promise.race([
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
          this.#stopSignal,
        ]);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.#running = false;
    this.#stopResolve?.();
    await this.#loop?.catch(() => undefined);
    await this.#pool?.end().catch(() => undefined);
  }
}

@Module({
  providers: [DashboardBriefingRuntime],
})
export class DashboardBriefingModule {}
