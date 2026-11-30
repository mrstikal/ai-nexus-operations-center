import { Module } from '@nestjs/common';
import { DashboardBriefingService } from '@nexus/application/dashboard/briefing';
import {
  DashboardQueryService,
  InMemoryDashboardSnapshotCache,
} from '@nexus/application/dashboard/queries';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createDashboardStore } from '@nexus/db/repositories/dashboard';
import { AuthModule } from '../auth/module.js';
import { DashboardController } from './controller.js';
import { NEXUS_DASHBOARD, type DashboardApi } from './tokens.js';

@Module({
  imports: [AuthModule],
  controllers: [DashboardController],
  providers: [
    {
      provide: NEXUS_DASHBOARD,
      useFactory: (): DashboardApi | null => {
        try {
          const store = createDashboardStore(
            createNexusDb(createNexusPool()),
          );
          return {
            queries: new DashboardQueryService(
              store,
              new InMemoryDashboardSnapshotCache(),
            ),
            briefings: new DashboardBriefingService(store),
          };
        } catch {
          return null;
        }
      },
    },
  ],
})
export class DashboardModule {}
