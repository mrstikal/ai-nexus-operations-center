import type { VerificationReviewReason } from '@nexus/contracts';

export type ReviewSubjectKind =
  | 'analysis'
  | 'classification'
  | 'extraction'
  | 'internal_note';

export interface ReviewPolicyInput {
  readonly kind: ReviewSubjectKind;
  readonly mode: 'replay' | 'live';
  readonly consequential: boolean;
  readonly contradictoryEvidence?: boolean;
  readonly uncertainInterpretation?: boolean;
}

export interface ReviewPolicyDecision {
  readonly required: boolean;
  readonly reasons: readonly VerificationReviewReason[];
}

/**
 * F28 review policy. Routine validated classification, extraction and internal
 * notes never trigger a reviewer. A consequential recommendation is reviewed
 * when it comes from a live model, when its evidence contradicts another
 * source, or when the interpretation is uncertain and affects the action.
 * Replay with straightforward facts stays on the deterministic path.
 */
export function evaluateReviewPolicy(
  input: ReviewPolicyInput,
): ReviewPolicyDecision {
  if (input.kind !== 'analysis') {
    return { required: false, reasons: [] };
  }
  const reasons: VerificationReviewReason[] = [];
  if (input.contradictoryEvidence === true) {
    reasons.push('contradictory_evidence');
  }
  if (input.consequential && input.uncertainInterpretation === true) {
    reasons.push('uncertain_interpretation');
  }
  if (input.mode === 'live' && input.consequential) {
    reasons.push('live_consequential');
  }
  return { required: reasons.length > 0, reasons };
}
