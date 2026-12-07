import type { SupplyCalculationResult } from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatMinor, formatUtcTimestamp } from './format';

export interface AlternativesProps {
  readonly calculation: SupplyCalculationResult | null;
  readonly recommendedOptionId: string | null;
}

export function Alternatives({ calculation, recommendedOptionId }: AlternativesProps) {
  if (calculation === null) {
    return (
      <div {...tourAnchorProps('case.alternatives.table')}>
        <Feedback variant="empty" title="No calculation evidence" testId="alternatives-empty">
          This case has no persisted calculation evidence, so no option comparison can be shown.
        </Feedback>
      </div>
    );
  }

  return (
    <div className="nexus-stack" data-testid="alternatives" {...tourAnchorProps('case.alternatives.table')}>
      <section className="nexus-panel" aria-labelledby="option-heading">
        <div className="nexus-panel__header">
          <h2 id="option-heading">Procurement options</h2>
          <StatusBadge tone={calculation.infeasible ? 'danger' : 'info'}>
            {calculation.infeasible ? 'Infeasible' : 'Bounded search'}
          </StatusBadge>
        </div>
        <p className="nexus-hint">
          Options are ranked by additional commitment, then arrival, then supplier ID. The complete
          latest-deadline set is shown last; earlier sets prove that early stock is not counted twice.
        </p>
        {calculation.optionSets.length === 0 ? (
          <Feedback variant="empty" title="No procurement option" testId="alternatives-no-options">
            No feasible supplier combination exists for the affected deadlines.
          </Feedback>
        ) : (
          calculation.optionSets.map((set, index) => (
            <section key={set.deadline} className="nexus-panel nexus-panel--nested">
              <div className="nexus-panel__header">
                <h3>
                  Deadline {formatUtcTimestamp(set.deadline)}
                  {index === calculation.optionSets.length - 1 ? ' · complete set' : ''}
                </h3>
                <StatusBadge tone={set.options.length === 0 ? 'danger' : 'info'}>
                  {set.options.length} option{set.options.length === 1 ? '' : 's'}
                </StatusBadge>
              </div>
              <DataTable
                caption={`Options due by ${formatUtcTimestamp(set.deadline)}`}
                columns={[
                  { key: 'rank', header: '#', align: 'right', render: (row) => row.rank },
                  {
                    key: 'suppliers',
                    header: 'Suppliers',
                    render: (row) => row.suppliers.map((supplier) => supplier.supplierReference).join(' + '),
                  },
                  {
                    key: 'commitment',
                    header: 'Additional commitment',
                    align: 'right',
                    render: (row) => formatMinor(row.additionalCommitmentMinor),
                  },
                  {
                    key: 'arrival',
                    header: 'Latest arrival',
                    render: (row) => formatUtcTimestamp(row.latestArrivalAt),
                  },
                  {
                    key: 'items',
                    header: 'Lines',
                    align: 'right',
                    render: (row) => row.items.length,
                  },
                  {
                    key: 'id',
                    header: 'Option',
                    render: (row) => <code>{row.optionId.slice(0, 12)}…</code>,
                  },
                  {
                    key: 'recommended',
                    header: 'Recommendation',
                    render: (row) =>
                      row.optionId === recommendedOptionId ? (
                        <StatusBadge tone="success">Recommended</StatusBadge>
                      ) : (
                        '—'
                      ),
                  },
                ]}
                rows={set.options}
                rowKey={(row) => row.optionId}
                testId="option-table"
                emptyMessage="No feasible option for this deadline."
              />
              {set.rejectedOffers.length > 0 ? (
                <details>
                  <summary>Rejected offers and reasons</summary>
                  <ul className="nexus-list">
                    {set.rejectedOffers.map((offer) => (
                      <li key={`${offer.productId}:${offer.supplierId}:${offer.reasonCode}`}>
                        Product <code>{offer.productId}</code>, supplier {offer.supplierId}:{' '}
                        {offer.reasonCode}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {set.rejectedOptions.length > 0 ? (
                <details>
                  <summary>Rejected options</summary>
                  <ul className="nexus-list">
                    {set.rejectedOptions.map((option) => (
                      <li key={`${option.deadline}:${option.supplierIds.join('-')}:${option.reasonCode}`}>
                        {option.supplierIds.join(' + ')}: {option.reasonCode}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </section>
          ))
        )}
      </section>

      <section className="nexus-panel" aria-labelledby="wait-heading">
        <div className="nexus-panel__header">
          <h2 id="wait-heading">Wait and notify</h2>
          <StatusBadge tone={calculation.waitingOption.feasible ? 'success' : 'review'}>
            {calculation.waitingOption.feasible ? 'Feasible' : 'Not feasible'}
          </StatusBadge>
        </div>
        <p>
          Revised arrival: {formatUtcTimestamp(calculation.waitingOption.revisedArrivalAt)}; affected
          orders: {calculation.waitingOption.affectedOrderIds.join(', ') || 'none'}.
        </p>
        {calculation.waitingOption.reasons.length > 0 ? (
          <ul className="nexus-list">
            {calculation.waitingOption.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : (
          <p className="nexus-hint">The notice covers the affected demand within the contract tolerance.</p>
        )}
      </section>

      <section className="nexus-panel" aria-labelledby="coverage-heading">
        <h2 id="coverage-heading">Coverage by deadline</h2>
        <DataTable
          caption="On-hand stock and confirmed inbound by deadline"
          columns={[
            { key: 'deadline', header: 'Deadline', render: (row) => formatUtcTimestamp(row.deadline) },
            { key: 'product', header: 'Product', render: (row) => <code>{row.productId}</code> },
            {
              key: 'available',
              header: 'Available at deadline',
              align: 'right',
              render: (row) => row.quantity,
            },
          ]}
          rows={calculation.coverageByDeadline}
          rowKey={(row) => `${row.productId}:${row.deadline}`}
          testId="coverage-table"
          emptyMessage="No deadline coverage rows were recorded."
        />
      </section>
    </div>
  );
}
