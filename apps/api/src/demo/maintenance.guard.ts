import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { NexusDb } from '@nexus/db/connection';
import { maintenanceEnabled } from '@nexus/db/repositories/sandbox-reset';
import { ProblemException } from '../errors.js';

interface MinimalRequest {
  readonly method?: string;
  readonly originalUrl?: string;
  readonly url?: string;
}

/**
 * A reset saga blocks business mutations while it drains and switches the
 * sandbox. Reads, authentication and the reset control routes stay reachable.
 */
export class MaintenanceGuard implements CanActivate {
  constructor(private readonly db: NexusDb | null) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<MinimalRequest>();
    const method = (request.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return true;
    }
    const url = request.originalUrl ?? request.url ?? '';
    if (
      url.startsWith('/api/v1/auth') ||
      url.startsWith('/api/v1/demo/reset')
    ) {
      return true;
    }
    if (!this.db) {
      return true;
    }
    const enabled = await maintenanceEnabled(this.db).catch(() => false);
    if (enabled) {
      throw new ProblemException(
        'DEPENDENCY_UNAVAILABLE',
        'A sandbox reset is in progress; business mutations are paused',
      );
    }
    return true;
  }
}
