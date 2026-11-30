import type { UiDescriptor } from '@nexus/contracts';
import { StatusBadge } from '../status-badge';
import {
  APPROVAL_CENTER_HREF,
  descriptorActionHref,
  type DescriptorActionContext,
} from './actions';

type ApprovalSummaryDescriptor = Extract<UiDescriptor, { kind: 'approval_summary' }>;

export interface ApprovalSummaryCardProps {
  readonly descriptor: ApprovalSummaryDescriptor;
  readonly context: DescriptorActionContext;
}

function amount(amountMinor: string | null): string {
  if (amountMinor === null) {
    return '—';
  }
  try {
    const value = BigInt(amountMinor);
    return `${(value < 0n ? -value : value).toString()} minor units`;
  } catch {
    return 'invalid amount';
  }
}

/**
 * Informational approval summary. It deliberately has no approve/reject
 * callback: decisions require the real approval center, exact revision/hash and
 * server-side role, expiry and separation checks. Only navigation links are
 * produced, from the closed action set.
 */
export function ApprovalSummaryCard({
  descriptor,
  context,
}: ApprovalSummaryCardProps) {
  const seen = new Set<string>();
  const navigation = descriptor.actions
    .map((action) => ({
      action,
      href: descriptorActionHref(action, context),
    }))
    .filter(
      (entry): entry is { action: typeof entry.action; href: string } =>
        entry.href !== null && !seen.has(entry.href) && seen.add(entry.href) !== undefined,
    );

  return (
    <section
      className="nexus-panel nexus-panel--nested nexus-panel--informational"
      aria-labelledby="descriptor-approval-heading"
      data-testid="descriptor-approval"
    >
      <div className="nexus-panel__header">
        <h3 id="descriptor-approval-heading">{descriptor.title}</h3>
        <StatusBadge tone="review">Information only</StatusBadge>
      </div>
      <p className="nexus-hint">
        This card describes the current server proposal. It cannot approve, reject or execute
        anything; the approval center checks the exact revision, plan hash, roles and expiry.
      </p>
      <dl className="nexus-detail-list">
        <div>
          <dt>Aggregate impact</dt>
          <dd>
            {descriptor.aggregateImpact === null
              ? 'Not stated'
              : `${amount(descriptor.aggregateImpact.amountMinor)} ${descriptor.aggregateImpact.currency}`}
          </dd>
        </div>
        <div>
          <dt>Required roles</dt>
          <dd>{descriptor.requiredRoles.join(', ')}</dd>
        </div>
        <div>
          <dt>Plan hash</dt>
          <dd>
            <code>{descriptor.planHash.slice(0, 12)}…</code>
          </dd>
        </div>
      </dl>
      <ul className="nexus-list">
        {descriptor.items.map((item) => (
          <li key={item.itemId}>
            {item.label}
            {item.amountMinor === null ? null : (
              <span className="nexus-hint"> · {amount(item.amountMinor)}</span>
            )}
          </li>
        ))}
      </ul>
      {navigation.length > 0 ? (
        <div className="nexus-form-actions">
          {navigation.map((entry) => (
            <a
              key={`${entry.action.action}-${entry.action.targetId}`}
              className="nexus-button nexus-button--quiet"
              data-testid={
                entry.href === APPROVAL_CENTER_HREF
                  ? 'approval-card-link'
                  : 'approval-card-case-link'
              }
              href={entry.href}
            >
              {entry.href === APPROVAL_CENTER_HREF
                ? 'Review in the approval center'
                : 'Open the referenced case'}
            </a>
          ))}
        </div>
      ) : null}
    </section>
  );
}
