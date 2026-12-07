'use client';

import type {
  ActionPayload,
  ActionProposalDetail,
  ApprovalDecisionResult,
  Evidence,
} from '@nexus/contracts';
import { SourceLocator, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatMinor, formatUtcTimestamp } from '../cases/format';
import { DecisionForm } from './decision-form';

function payloadRows(payload: ActionPayload): ReadonlyArray<{ label: string; value: string }> {
  switch (payload.kind) {
    case 'enterprise.create_purchase_order':
      return [
        { label: 'Supplier', value: payload.supplierId },
        { label: 'Source purchase order', value: payload.sourcePurchaseOrderId },
        { label: 'Lines', value: String(payload.lines.length) },
        { label: 'Expedite charge', value: formatMinor(payload.expediteChargeMinor) },
      ];
    case 'enterprise.send_message':
      return [
        {
          label: 'Recipient',
          value: `${payload.recipient.system}:${payload.recipient.type}:${payload.recipient.id}@${payload.recipient.version}`,
        },
        { label: 'Subject', value: payload.subject },
        { label: 'Parts', value: String(payload.parts.length) },
      ];
    case 'case.add_internal_note':
      return [{ label: 'Note', value: payload.text }];
    case 'enterprise.mark_invoice_reconciled':
      return [
        { label: 'Invoice', value: payload.invoiceId },
        { label: 'Reconciliation report', value: payload.reportId },
      ];
    case 'enterprise.hold_invoice':
      return [
        { label: 'Invoice', value: payload.invoiceId },
        { label: 'Reason', value: payload.reason },
      ];
    case 'enterprise.post_goods_receipt':
      return [
        { label: 'Purchase order', value: payload.purchaseOrderId },
        { label: 'Delivery reference', value: payload.deliveryReference },
        { label: 'Lines', value: String(payload.lines.length) },
      ];
    case 'enterprise.create_replacement_shipment':
      return [
        { label: 'Order', value: payload.orderId },
        { label: 'Delivery', value: payload.deliveryId },
        { label: 'Lines', value: String(payload.lines.length) },
      ];
    case 'enterprise.create_return_authorization':
      return [
        { label: 'Order', value: payload.orderId },
        { label: 'Delivery', value: payload.deliveryId },
        { label: 'Lines', value: String(payload.lines.length) },
      ];
    case 'enterprise.create_credit_note_draft':
      return [
        { label: 'Invoice', value: payload.invoiceId },
        { label: 'Amount', value: formatMinor(payload.amountMinor) },
        { label: 'Reason', value: payload.reason },
      ];
    case 'enterprise.change_delivery_address':
      return [
        { label: 'Order', value: payload.orderId },
        { label: 'City', value: payload.address.city },
        { label: 'Postal code', value: payload.address.postalCode },
        { label: 'Country', value: payload.address.countryCode },
      ];
  }
}

function payloadDetail(payload: ActionPayload): string | null {
  if (payload.kind === 'enterprise.create_purchase_order') {
    return payload.lines
      .map(
        (line) =>
          `${line.productId} · qty ${line.quantity} · ${formatMinor(line.unitPriceMinor)} · arrival ${formatUtcTimestamp(line.arrivalAt)} · agreement ${line.agreementId}`,
      )
      .join('\n');
  }
  if (payload.kind === 'enterprise.send_message') {
    return payload.parts
      .map((part) => {
        if (part.kind === 'text') {
          return part.text;
        }
        if (part.kind === 'verified_claim') {
          return `[verified claim ${part.claimId}] ${part.text}`;
        }
        return `[receipt ${part.binding.output} from ${part.binding.fromItemId}] ${part.label}`;
      })
      .join('\n');
  }
  if (payload.kind === 'case.add_internal_note') {
    return payload.text;
  }
  return null;
}

function evidenceTone(status: string): 'success' | 'danger' {
  return status === 'available' ? 'success' : 'danger';
}

export interface ProposalReviewProps {
  readonly detail: ActionProposalDetail;
  readonly evidence: readonly Evidence[];
  readonly roles: readonly string[];
  readonly onDecided: (result: ApprovalDecisionResult) => void;
  readonly onConflict: (message: string) => void;
}

export function ProposalReview({
  detail,
  evidence,
  roles,
  onDecided,
  onConflict,
}: ProposalReviewProps) {
  const revision = detail.revision;
  const evidenceById = new Map(evidence.map((entry) => [entry.id, entry]));
  return (
    <div className="nexus-stack" data-testid="proposal-review" {...tourAnchorProps('approvals.decision')}>
      <dl className="nexus-detail-list">
        <div>
          <dt>Proposal</dt>
          <dd>
            <code>{detail.proposal.id}</code>
          </dd>
        </div>
        <div>
          <dt>Revision</dt>
          <dd>{revision.revisionNumber}</dd>
        </div>
        <div>
          <dt>Plan hash</dt>
          <dd>
            <code data-testid="review-plan-hash">{revision.planHash}</code>
          </dd>
        </div>
        <div>
          <dt>Policy</dt>
          <dd>
            {revision.policyRevision} · <code>{revision.policyContentHash.slice(0, 16)}…</code>
          </dd>
        </div>
        <div>
          <dt>Aggregate impact</dt>
          <dd data-testid="review-impact">
            {revision.aggregateImpact
              ? formatMinor(revision.aggregateImpact.amountMinor)
              : 'not financial'}
          </dd>
        </div>
        <div>
          <dt>Required roles</dt>
          <dd>{revision.requiredRoles.join(', ') || 'none'}</dd>
        </div>
        <div>
          <dt>Your roles</dt>
          <dd>{roles.join(', ') || 'none'}</dd>
        </div>
        <div>
          <dt>Editor</dt>
          <dd>
            {revision.createdBy.kind} {revision.createdBy.id}
            {revision.createdBy.roles.length > 0
              ? ` · ${revision.createdBy.roles.join(', ')}`
              : ''}
          </dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{formatUtcTimestamp(revision.createdAt)}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd data-testid="review-expiry">{formatUtcTimestamp(revision.expiresAt)}</dd>
        </div>
      </dl>

      {revision.items.map((item, index) => {
        const rows = payloadRows(item.payload);
        const detailText = payloadDetail(item.payload);
        return (
          <section
            key={item.itemId}
            className="nexus-panel nexus-panel--nested"
            aria-labelledby={`item-${index}-heading`}
            data-testid="review-item"
          >
            <div className="nexus-panel__header">
              <h3 id={`item-${index}-heading`}>
                Item {index + 1} · {item.payload.kind}
              </h3>
              <StatusBadge tone="info">depends on {item.dependsOnItemIds.length}</StatusBadge>
            </div>
            <p className="nexus-hint">
              <span className="nexus-fact__label">Before </span>
              target {item.target.system}:{item.target.type}:{item.target.id} at version{' '}
              {item.target.version}
            </p>
            <dl className="nexus-detail-list">
              {rows.map((row) => (
                <div key={row.label}>
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
            {detailText ? (
              <pre className="nexus-code-block" data-testid="review-payload-detail">
                {detailText.length > 4000 ? `${detailText.slice(0, 4000)}\n… bounded` : detailText}
              </pre>
            ) : null}
            <p className="nexus-fact__label">Evidence and source versions</p>
            <ul className="nexus-list">
              {item.evidenceIds.map((evidenceId) => {
                const entry = evidenceById.get(evidenceId);
                return (
                  <li key={evidenceId}>
                    <code>{evidenceId}</code>
                    {entry ? (
                      <>
                        {' '}
                        <StatusBadge tone={evidenceTone(entry.sourceStatus)}>
                          {entry.kind}
                        </StatusBadge>{' '}
                        {entry.sourceRef
                          ? `${entry.sourceRef.system}:${entry.sourceRef.type}@${entry.sourceRef.version}`
                          : 'no enterprise reference'}
                        {entry.missingReason ? ` · missing: ${entry.missingReason}` : ''}
                        {entry.locator ? (
                          <SourceLocator locator={entry.locator} label="Locator" />
                        ) : null}
                      </>
                    ) : (
                      ' · not loaded'
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}

      <DecisionForm detail={detail} roles={roles} onDecided={onDecided} onConflict={onConflict} />
    </div>
  );
}
