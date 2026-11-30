import type { DashboardAttentionItem } from '@nexus/contracts';

export interface DashboardAttentionInput {
  readonly needsInput: readonly {
    readonly id: string;
    readonly title: string;
    readonly updatedAt: string;
  }[];
  readonly needsApproval: readonly {
    readonly id: string;
    readonly title: string;
    readonly updatedAt: string;
  }[];
  readonly escalated: readonly {
    readonly id: string;
    readonly title: string;
    readonly updatedAt: string;
  }[];
  readonly blockedRuns: readonly {
    readonly runId: string;
    readonly caseId: string;
    readonly status: 'blocked' | 'budget_exhausted';
    readonly lastError: string | null;
    readonly updatedAt: string;
  }[];
  readonly deadLetters: readonly {
    readonly id: string;
    readonly eventType: string | null;
    readonly reasonCode: string;
    readonly reasonDetail: string;
    readonly receivedAt: string;
  }[];
  readonly unknownActions: readonly {
    readonly executionId: string;
    readonly caseId: string;
    readonly commandKind: string;
    readonly updatedAt: string;
  }[];
}

const SEVERITY_ORDER: Record<DashboardAttentionItem['severity'], number> = {
  danger: 0,
  review: 1,
  info: 2,
};

const KIND_ORDER: Record<DashboardAttentionItem['kind'], number> = {
  action_unknown: 0,
  dead_letter: 1,
  run_blocked: 2,
  run_budget_exhausted: 3,
  case_needs_approval: 4,
  case_needs_input: 5,
  case_escalated: 6,
};

function plain(value: string, maxLength: number): string {
  const text = [...value]
    .map((character) => {
      if (character === '<') {
        return '‹';
      }
      if (character === '>') {
        return '›';
      }
      const code = character.charCodeAt(0);
      return code <= 8 ||
        code === 11 ||
        code === 12 ||
        (code >= 14 && code <= 31) ||
        code === 127
        ? ' '
        : character;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * Deterministic attention ordering from server rows. No model is involved and
 * the UI maps each kind/case/run id to a fixed same-origin route.
 */
export function buildAttentionItems(
  input: DashboardAttentionInput,
): DashboardAttentionItem[] {
  const items: DashboardAttentionItem[] = [];
  for (const action of input.unknownActions) {
    items.push({
      id: `action:${action.executionId}`,
      kind: 'action_unknown',
      severity: 'danger',
      title: `Unknown execution · ${plain(action.commandKind, 100)}`,
      detail: 'Receipt reconciliation is required before any retry or success claim.',
      caseId: action.caseId,
      runId: null,
    });
  }
  for (const dead of input.deadLetters) {
    items.push({
      id: `dead:${dead.id}`,
      kind: 'dead_letter',
      severity: 'danger',
      title: `Dead letter · ${plain(dead.reasonCode, 100)}`,
      detail: plain(dead.reasonDetail, 500),
      caseId: null,
      runId: null,
    });
  }
  for (const run of input.blockedRuns) {
    items.push({
      id: `run:${run.runId}`,
      kind: run.status === 'blocked' ? 'run_blocked' : 'run_budget_exhausted',
      severity: 'danger',
      title:
        run.status === 'blocked'
          ? 'Workflow blocked'
          : 'Workflow budget exhausted',
      detail: run.lastError === null ? null : plain(run.lastError, 500),
      caseId: run.caseId,
      runId: run.runId,
    });
  }
  for (const entry of input.needsApproval) {
    items.push({
      id: `case:${entry.id}`,
      kind: 'case_needs_approval',
      severity: 'review',
      title: plain(entry.title, 200),
      detail: 'A whole-plan revision is waiting for its required role slots.',
      caseId: entry.id,
      runId: null,
    });
  }
  for (const entry of input.needsInput) {
    items.push({
      id: `case:${entry.id}`,
      kind: 'case_needs_input',
      severity: 'review',
      title: plain(entry.title, 200),
      detail: 'The workflow needs human input before it can continue.',
      caseId: entry.id,
      runId: null,
    });
  }
  for (const entry of input.escalated) {
    items.push({
      id: `case:${entry.id}`,
      kind: 'case_escalated',
      severity: 'review',
      title: plain(entry.title, 200),
      detail: 'The case escalated without a successful required plan.',
      caseId: entry.id,
      runId: null,
    });
  }
  return items
    .sort(
      (left, right) =>
        SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
        KIND_ORDER[left.kind] - KIND_ORDER[right.kind] ||
        left.id.localeCompare(right.id),
    )
    .slice(0, 50);
}
