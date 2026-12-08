import { Controller, Get, Inject, Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  createHttpTelemetryMiddleware,
  TelemetryRuntime,
  telemetryConfigFromEnv,
} from '@nexus/observability/otel';
import { processMetrics } from '@nexus/observability/metrics';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { AuthModule } from './auth/module.js';
import { CasesModule } from './cases/module.js';
import { DashboardModule } from './dashboard/module.js';
import { DemoModule } from './demo/module.js';
import { MaintenanceGuard } from './demo/maintenance.guard.js';
import { AdminModule } from './admin/module.js';
import { EvaluationsModule } from './evaluations/module.js';
import { AssistantModule } from './assistant/module.js';
import { DocumentsModule } from './documents/module.js';
import { ExecutionModule } from './execution/module.js';
import { ActionsModule } from './actions.module.js';
import { IngressModule } from './ingress/module.js';
import { KnowledgeModule } from './knowledge/module.js';
import { MemoryModule } from './memory/module.js';
import { ProposalsModule } from './proposals/module.js';
import { RunsModule } from './runs/module.js';
import { VerificationModule } from './verification/module.js';
import { ProblemFilter } from './errors.js';

export const HEALTH_PROVIDER = 'NEXUS_HEALTH_PROVIDER';

export interface HealthProvider {
  readonly name: string;
  readonly ready: boolean;
}

export interface HealthResponse {
  readonly status: 'ok';
  readonly service: 'api';
  readonly provider: string;
  readonly ready: boolean;
  readonly injected: true;
}

@Controller('health')
export class HealthController {
  constructor(@Inject(HEALTH_PROVIDER) private readonly provider: HealthProvider) {}

  @Get()
  read(): HealthResponse {
    return {
      status: 'ok',
      service: 'api',
      provider: this.provider.name,
      ready: this.provider.ready,
      injected: true,
    };
  }

  @Get('live')
  live(): { status: 'ok'; service: 'api' } {
    return { status: 'ok', service: 'api' };
  }

  @Get('ready')
  ready(): {
    status: 'ok' | 'degraded';
    service: 'api';
    provider: string;
    ready: boolean;
  } {
    return {
      status: this.provider.ready ? 'ok' : 'degraded',
      service: 'api',
      provider: this.provider.name,
      ready: this.provider.ready,
    };
  }
}

@Module({
  imports: [
    AuthModule,
    ActionsModule,
    AdminModule,
    AssistantModule,
    CasesModule,
    DashboardModule,
    DemoModule,
    DocumentsModule,
    EvaluationsModule,
    ExecutionModule,
    IngressModule,
    KnowledgeModule,
    MemoryModule,
    RunsModule,
    ProposalsModule,
    VerificationModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: HEALTH_PROVIDER,
      useFactory: (): HealthProvider => ({ name: 'f01-injected-provider', ready: true }),
    },
  ],
})
export class ApiModule {}

export async function createApiApp(): Promise<INestApplication> {
  const app = await NestFactory.create(ApiModule, { logger: false });
  const telemetry = new TelemetryRuntime(
    telemetryConfigFromEnv(process.env, { serviceName: 'nexus-api' }),
    { registry: processMetrics },
  );
  app.use(
    createHttpTelemetryMiddleware(telemetry) as unknown as (
      request: unknown,
      response: unknown,
      next: () => void,
    ) => void,
  );
  app.useGlobalFilters(new ProblemFilter());
  const maintenanceDb = (() => {
    try {
      return createNexusDb(createNexusPool('api'));
    } catch {
      return null;
    }
  })();
  app.useGlobalGuards(new MaintenanceGuard(maintenanceDb));
  return app;
}
