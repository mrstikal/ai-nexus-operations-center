'use client';

import { UiDescriptorSchema } from '@nexus/contracts';
import { Feedback } from '../feedback';
import type { DescriptorActionContext } from './actions';
import { AlternativesCard } from './alternatives';
import { ApprovalSummaryCard } from './approval-summary';
import { ClarificationCard, type DescriptorClarificationSubmission } from './clarification';
import { DiscrepanciesCard } from './discrepancies';
import { EvidenceCard } from './evidence';

export type { DescriptorActionContext, DescriptorClarificationSubmission };
export {
  APPROVAL_CENTER_HREF,
  descriptorActionHref,
  descriptorActionLabel,
} from './actions';

export interface UiDescriptorViewProps {
  /**
   * Untrusted descriptor object. It is re-validated here even when the caller
   * built it; an unknown kind, undeclared field, HTML tag or non-UUID action
   * target is rejected instead of rendered.
   */
  readonly descriptor: unknown;
  readonly context: DescriptorActionContext;
  readonly onSubmitClarification?: (
    submission: DescriptorClarificationSubmission,
  ) => void;
  readonly clarificationPending?: boolean;
  readonly clarificationError?: string | null;
}

export function UiDescriptorView({
  descriptor,
  context,
  onSubmitClarification,
  clarificationPending = false,
  clarificationError = null,
}: UiDescriptorViewProps) {
  const parsed = UiDescriptorSchema.safeParse(descriptor);
  if (!parsed.success) {
    return (
      <Feedback variant="error" title="Card rejected" testId="descriptor-rejected">
        This contextual card did not match the closed descriptor contract and was not rendered.
      </Feedback>
    );
  }
  const value = parsed.data;
  switch (value.kind) {
    case 'clarification_form':
      return onSubmitClarification ? (
        <ClarificationCard
          descriptor={value}
          onSubmit={onSubmitClarification}
          pending={clarificationPending}
          error={clarificationError}
        />
      ) : (
        <Feedback variant="error" title="Card rejected" testId="descriptor-rejected">
          A clarification form requires the server-validated case input control.
        </Feedback>
      );
    case 'alternatives_table':
      return <AlternativesCard descriptor={value} />;
    case 'discrepancy_list':
      return <DiscrepanciesCard descriptor={value} />;
    case 'evidence_list':
      return <EvidenceCard descriptor={value} context={context} />;
    case 'approval_summary':
      return <ApprovalSummaryCard descriptor={value} context={context} />;
    default:
      return (
        <Feedback variant="error" title="Card rejected" testId="descriptor-rejected">
          This contextual card kind is not part of the renderer catalog.
        </Feedback>
      );
  }
}
