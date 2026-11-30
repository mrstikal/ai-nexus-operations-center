import type { DashboardBriefingService } from '@nexus/application/dashboard/briefing';
import type { DashboardQueryService } from '@nexus/application/dashboard/queries';

export const NEXUS_DASHBOARD = 'NEXUS_DASHBOARD';

export interface DashboardApi {
  readonly queries: DashboardQueryService;
  readonly briefings: DashboardBriefingService;
}
