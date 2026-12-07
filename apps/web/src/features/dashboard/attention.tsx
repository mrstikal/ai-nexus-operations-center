import Link from 'next/link';
import type { DashboardSnapshot } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';

export interface DashboardAttentionProps {
  readonly snapshot: DashboardSnapshot;
}

const SEVERITY_TONE = {
  danger: 'danger',
  review: 'review',
  info: 'info',
} as const;

export function DashboardAttention({ snapshot }: DashboardAttentionProps) {
  return (
    <section className="nexus-panel" aria-labelledby="dashboard-attention-heading" data-testid="dashboard-attention" {...tourAnchorProps('dashboard.attention')}>
      <div className="nexus-panel__header">
        <h2 id="dashboard-attention-heading">Attention queue</h2>
        <span className="nexus-hint">{snapshot.attention.length} item(s)</span>
      </div>
      {snapshot.attention.length === 0 ? (
        <Feedback variant="empty" title="No attention item" testId="dashboard-attention-empty">
          No case, workflow, dead letter or unknown execution currently needs attention.
        </Feedback>
      ) : (
        <ol className="nexus-list">
          {snapshot.attention.map((item) => (
            <li key={item.id} data-testid="dashboard-attention-item">
              <div className="nexus-inline-status">
                <StatusBadge tone={SEVERITY_TONE[item.severity]}>{item.kind}</StatusBadge>
                {item.caseId === null ? null : (
                  <Link href={`/cases/${item.caseId}`}>Open case</Link>
                )}
              </div>
              <p>
                <strong>{item.title}</strong>
                {item.detail === null ? null : <> — {item.detail}</>}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
