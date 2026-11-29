import type {
  Actor,
  VerificationDisagreementResponse,
  VerificationView,
} from '@nexus/contracts';

export const NEXUS_VERIFICATION = 'NEXUS_VERIFICATION';

export interface VerificationApi {
  view(caseId: string): Promise<VerificationView>;
  disagree(input: {
    readonly caseId: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
    readonly actor: Actor;
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<VerificationDisagreementResponse>;
}
