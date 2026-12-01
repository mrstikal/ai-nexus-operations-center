import type { UiDescriptor } from '@nexus/contracts';

type AlternativesTableDescriptor = Extract<UiDescriptor, { kind: 'alternatives_table' }>;

function cell(value: string | number | null): string {
  return value === null ? '—' : String(value);
}

export interface AlternativesCardProps {
  readonly descriptor: AlternativesTableDescriptor;
}

/**
 * Read-only comparison table. Rows are bounded arrays of plain values from the
 * server calculation; nothing here is executable or a destination.
 */
export function AlternativesCard({ descriptor }: AlternativesCardProps) {
  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="descriptor-alternatives-heading"
      data-testid="descriptor-alternatives"
    >
      <div className="nexus-panel__header">
        <h3 id="descriptor-alternatives-heading">{descriptor.title}</h3>
        <span className="nexus-hint">Deterministic comparison</span>
      </div>
      <div className="nexus-table-wrap" tabIndex={0}>
        <table className="nexus-table">
          <thead>
            <tr>
              {descriptor.columns.map((column) => (
                <th key={column.key} scope="col">
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {descriptor.rows.map((row, rowIndex) => (
              <tr key={`row-${String(rowIndex)}`}>
                {descriptor.columns.map((column, columnIndex) => (
                  <td key={`${column.key}-${String(columnIndex)}`}>
                    {cell(row[columnIndex] ?? null)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {descriptor.rejectedReasons.length > 0 ? (
        <details>
          <summary>Rejected alternatives</summary>
          <ul className="nexus-list">
            {descriptor.rejectedReasons.map((reason, index) => (
              <li key={`reason-${String(index)}`}>{reason}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <p className="nexus-hint">
        Amounts are integer minor units from the persisted calculation, not an assistant estimate.
      </p>
    </section>
  );
}
