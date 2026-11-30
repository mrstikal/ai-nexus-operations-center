import type { CaseDetail, RunDetail } from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge } from '@nexus/ui';
import { formatUtcTimestamp } from '../cases/format';
import type { CustomerModel } from './model';

export interface CustomerContextProps {
  readonly caseDetail: CaseDetail;
  readonly model: CustomerModel;
  readonly run: RunDetail | null;
  readonly prompt: string | null;
}

/**
 * Exact customer/order context. Every field is persisted evidence from the
 * authoritative simulator read; nothing in this panel comes from model text.
 */
export function CustomerContext({ caseDetail, model, run, prompt }: CustomerContextProps) {
  const customer = model.customer;
  const order = model.order;
  const claim = model.claim;
  const investigation = model.investigation;
  return (
    <div className="nexus-stack" data-testid="customer-context">
      <section className="nexus-panel" aria-labelledby="customer-summary-heading">
        <div className="nexus-panel__header">
          <h2 id="customer-summary-heading">Customer request</h2>
          <StatusBadge tone="info">Source-backed context</StatusBadge>
        </div>
        <p>{caseDetail.summary ?? 'No operator summary was recorded.'}</p>
        <dl className="nexus-detail-list">
          <div>
            <dt>Case status</dt>
            <dd>{caseDetail.status}</dd>
          </div>
          <div>
            <dt>Workflow</dt>
            <dd>
              {run === null
                ? 'The worker has not started this case yet.'
                : `${run.definitionName}@${run.definitionVersion} · ${run.status}`}
            </dd>
          </div>
          <div>
            <dt>Wait</dt>
            <dd>{run?.waitReason?.kind ?? 'none'}</dd>
          </div>
        </dl>
        {prompt !== null ? (
          <Feedback variant="notice" title="The workflow is waiting for human input">
            {prompt}
          </Feedback>
        ) : null}
      </section>

      {claim === null && investigation === null ? (
        <Feedback variant="empty" title="No validated customer claim yet">
          Provide the intent, exact customer reference, optional order reference and the customer
          message in the request intake. The workflow never guesses a customer or order from names.
        </Feedback>
      ) : (
        <>
          {claim !== null ? (
            <section className="nexus-panel" aria-labelledby="customer-claim-heading">
              <div className="nexus-panel__header">
                <h2 id="customer-claim-heading">Operator-authored claim</h2>
                <StatusBadge tone="neutral">{claim.intent}</StatusBadge>
              </div>
              <dl className="nexus-detail-list" data-testid="customer-claim">
                <div>
                  <dt>Request</dt>
                  <dd>
                    <code>{claim.requestId}</code>
                  </dd>
                </div>
                <div>
                  <dt>Customer reference</dt>
                  <dd>{claim.customerReference ?? 'not supplied'}</dd>
                </div>
                <div>
                  <dt>Order reference</dt>
                  <dd>{claim.orderReference ?? 'not supplied'}</dd>
                </div>
                <div>
                  <dt>Requested quantity</dt>
                  <dd>{claim.requestedQuantity ?? 'not supplied'}</dd>
                </div>
                <div>
                  <dt>Address</dt>
                  <dd>
                    {claim.address === undefined
                      ? 'not supplied'
                      : `${claim.address.line1}${claim.address.line2 === null ? '' : `, ${claim.address.line2}`}, ${claim.address.postalCode} ${claim.address.city}, ${claim.address.countryCode}`}
                  </dd>
                </div>
                <div>
                  <dt>Message</dt>
                  <dd data-testid="customer-claim-message">{claim.message}</dd>
                </div>
              </dl>
            </section>
          ) : null}

          {customer !== null && order !== null ? (
            <div className="nexus-card-grid">
              <section className="nexus-panel" aria-labelledby="customer-identity-heading">
                <div className="nexus-panel__header">
                  <h2 id="customer-identity-heading">Exact identity</h2>
                  <StatusBadge tone={customer.status === 'active' ? 'success' : 'danger'}>
                    {customer.status}
                  </StatusBadge>
                </div>
                <dl className="nexus-detail-list" data-testid="customer-identity">
                  <div>
                    <dt>Customer</dt>
                    <dd>
                      {customer.name} · <code>{customer.reference}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Customer ID</dt>
                    <dd>
                      <code>{customer.id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Version</dt>
                    <dd>{customer.version}</dd>
                  </div>
                  <div>
                    <dt>Order</dt>
                    <dd>
                      <code>{order.reference}</code> · {order.status}
                    </dd>
                  </div>
                  <div>
                    <dt>Order version</dt>
                    <dd>{order.version}</dd>
                  </div>
                  <div>
                    <dt>Promised delivery</dt>
                    <dd>{formatUtcTimestamp(order.promisedDeliveryAt)}</dd>
                  </div>
                  <div>
                    <dt>Shipped</dt>
                    <dd>{formatUtcTimestamp(order.shippedAt)}</dd>
                  </div>
                  <div>
                    <dt>Delivered</dt>
                    <dd>{formatUtcTimestamp(order.deliveredAt)}</dd>
                  </div>
                  <div>
                    <dt>Billing evidence</dt>
                    <dd data-testid="customer-billing">
                      {model.billing === null
                        ? 'No linked B report'
                        : `Report ${model.billing.reportId} · invoice ${model.billing.invoiceId} v${model.billing.invoiceVersion}`}
                    </dd>
                  </div>
                </dl>
              </section>

              <section className="nexus-panel" aria-labelledby="customer-lines-heading">
                <div className="nexus-panel__header">
                  <h2 id="customer-lines-heading">Order lines</h2>
                  <span className="nexus-hint">Returned, damaged and replaced counters come from the simulator.</span>
                </div>
                <DataTable
                  caption="Delivered lines and prior customer effects"
                  columns={[
                    { key: 'number', header: 'Line', render: (row) => row.lineNumber },
                    {
                      key: 'product',
                      header: 'Product',
                      render: (row) => `${row.productSku} · ${row.productId}`,
                    },
                    { key: 'quantity', header: 'Quantity', align: 'right', render: (row) => row.quantity },
                    {
                      key: 'returned',
                      header: 'Returned',
                      align: 'right',
                      render: (row) => row.returnedQuantity,
                    },
                    {
                      key: 'damaged',
                      header: 'Damaged',
                      align: 'right',
                      render: (row) => row.damagedQuantity,
                    },
                    {
                      key: 'replaced',
                      header: 'Replaced',
                      align: 'right',
                      render: (row) => row.replacedQuantity,
                    },
                  ]}
                  rows={order.lines}
                  rowKey={(row) => row.lineId}
                  testId="customer-order-lines"
                  emptyMessage="No delivered line is recorded for this order."
                />
              </section>
            </div>
          ) : (
            <Feedback variant="read-only" title="Identity not resolved">
              The workflow has no exact customer and order yet. The request stays unresolved; no
              action, communication or financial value is proposed.
            </Feedback>
          )}
        </>
      )}
      <p className="nexus-hint">
        Identity, stock and money values are never derived from the free-form customer message. The
        model may only phrase non-material prose around the server-verified claims.
      </p>
    </div>
  );
}
