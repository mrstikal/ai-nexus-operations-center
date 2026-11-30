import {
  EnterpriseSandboxLifecycleReceiptSchema,
  type EnterpriseSandboxLifecycleReceipt,
} from '@nexus/contracts';
import type { SandboxLifecyclePort } from '@nexus/application/demo/reset';

export interface EnterpriseLifecycleEnvironment {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

export function enterpriseLifecycleEnvironmentFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EnterpriseLifecycleEnvironment {
  const baseUrl = env['ENTERPRISE_SIM_BASE_URL'];
  const token = env['ENTERPRISE_SIM_LIFECYCLE_TOKEN'];
  if (
    typeof baseUrl !== 'string' ||
    baseUrl === '' ||
    typeof token !== 'string' ||
    token === ''
  ) {
    throw new Error('Enterprise simulator lifecycle URL/token are not configured');
  }
  return { baseUrl, token };
}

/**
 * Worker-only adapter for the private enterprise simulator lifecycle routes.
 * The lifecycle token must never be given to the browser or CLI tools.
 */
export class EnterpriseLifecycleHttpClient implements SandboxLifecyclePort {
  constructor(private readonly config: EnterpriseLifecycleEnvironment) {}

  freeze(sandboxId: string): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.post(`internal/sandboxes/${sandboxId}/freeze`, { sandboxId });
  }

  seed(input: {
    readonly sandboxId: string;
    readonly name: string;
    readonly businessEffectiveAt: string;
  }): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.post('internal/sandboxes/seed', input);
  }

  activate(sandboxId: string): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.post(`internal/sandboxes/${sandboxId}/activate`, { sandboxId });
  }

  retire(sandboxId: string): Promise<EnterpriseSandboxLifecycleReceipt> {
    return this.post(`internal/sandboxes/${sandboxId}/retire`, { sandboxId });
  }

  private async post(
    route: string,
    body: unknown,
  ): Promise<EnterpriseSandboxLifecycleReceipt> {
    const response = await fetch(
      `${this.config.baseUrl.replace(/\/$/, '')}/${route}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.config.token}`,
          'x-correlation-id': 'sandbox-reset',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Enterprise sandbox lifecycle request failed with status ${response.status}`,
      );
    }
    return EnterpriseSandboxLifecycleReceiptSchema.parse(await response.json());
  }
}

export function createSandboxLifecyclePort(
  env: NodeJS.ProcessEnv = process.env,
): SandboxLifecyclePort {
  return new EnterpriseLifecycleHttpClient(
    enterpriseLifecycleEnvironmentFromEnv(env),
  );
}
