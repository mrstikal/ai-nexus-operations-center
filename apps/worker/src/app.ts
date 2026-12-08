import { Inject, Injectable, Module } from '@nestjs/common';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ActionModule } from './action.module.js';
import { AssistantModule } from './assistant.module.js';
import { DashboardBriefingModule } from './dashboard.module.js';
import { DocumentModule } from './document.module.js';
import { MessagingModule } from './messaging.module.js';
import { KnowledgeIndexingModule } from './knowledge-indexing.module.js';
import { KnowledgeQueryModule } from './knowledge-query.module.js';
import { LifecycleModule } from './lifecycle.module.js';
import { ModelPreflightModule } from './model-preflight.module.js';
import { ProposalEventsModule } from './proposal-events.module.js';
import { RetentionModule } from './retention.module.js';
import { WorkflowModule } from './workflow.module.js';

export const WORKER_PROVIDER = 'NEXUS_WORKER_PROVIDER';

export interface WorkerProvider {
  readonly name: string;
  readonly ready: boolean;
}

@Injectable()
export class WorkerStatus {
  constructor(@Inject(WORKER_PROVIDER) readonly provider: WorkerProvider) {}
}

@Module({
  imports: [
    ActionModule,
    AssistantModule,
    DashboardBriefingModule,
    DocumentModule,
    MessagingModule,
    WorkflowModule,
    ProposalEventsModule,
    KnowledgeIndexingModule,
    KnowledgeQueryModule,
    LifecycleModule,
    ModelPreflightModule,
    RetentionModule,
  ],
  providers: [
    {
      provide: WORKER_PROVIDER,
      useFactory: (): WorkerProvider => ({ name: 'f01-worker-provider', ready: true }),
    },
    WorkerStatus,
  ],
})
export class WorkerModule {}

export async function createWorkerContext(): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(WorkerModule, { logger: false });
}
