import type { ActionProposalDetail, RunDetail } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import type { CustomerModel } from './model';

interface MessagePartView {
  readonly kind: string;
  readonly text: string;
}

interface MessagePlanView {
  readonly recipient: string;
  readonly channel: string;
  readonly subject: string;
  readonly parts: readonly MessagePartView[];
}

function messagePlanFrom(proposal: ActionProposalDetail | null): MessagePlanView | null {
  if (proposal === null) {
    return null;
  }
  for (const item of proposal.revision.items) {
    const payload = item.payload;
    if (payload.kind !== 'enterprise.send_message') {
      continue;
    }
    const parts = Array.isArray((payload as { parts?: unknown }).parts)
      ? ((payload as { parts: unknown[] }).parts as unknown[]).flatMap((part) => {
          if (part === null || typeof part !== 'object' || Array.isArray(part)) {
            return [];
          }
          const source = part as { kind?: unknown; text?: unknown };
          const kind = typeof source.kind === 'string' ? source.kind : 'text';
          const text = typeof source.text === 'string' ? source.text : '';
          return [{ kind, text }];
        })
      : [];
    const raw = payload as unknown as Record<string, unknown>;
    return {
      recipient: `${item.target.system}:${item.target.type}:${item.target.id}@${item.target.version}`,
      channel: typeof raw['channel'] === 'string' ? raw['channel'] : 'email',
      subject: typeof raw['subject'] === 'string' ? raw['subject'] : '',
      parts,
    };
  }
  return null;
}

function deliveryState(proposal: ActionProposalDetail | null, run: RunDetail | null): string {
  if (proposal === null) {
    return 'No message is planned; the case has no approved plan and nothing was sent.';
  }
  if (proposal.proposal.status !== 'approved') {
    return 'The message is part of a whole-plan proposal and is not sent until the required human roles approve that exact revision.';
  }
  if (run === null) {
    return 'The plan is approved; the worker has not reported an execution state yet.';
  }
  if (run.status === 'completed') {
    return 'The plan containing this message completed. The simulator receipt and any partial effect are in the case history; this panel does not infer a send from model text.';
  }
  if (run.status === 'failed' || run.status === 'cancelled') {
    return 'The run is terminal without a completed plan. A failed dependent message is never reported as sent; inspect the execution trace for the committed effects.';
  }
  return `The plan is approved and the run is ${run.status.replaceAll('_', ' ')}. Delivery is confirmed only by the persisted simulator receipt.`;
}

export interface ResponseDraftProps {
  readonly model: CustomerModel;
  readonly proposal: ActionProposalDetail | null;
  readonly run: RunDetail | null;
}

/**
 * The model-authored prose and server-built verified claims. Approval is
 * deliberately absent: the typed whole-plan revision is approved on the
 * approval center, never a generated sentence.
 */
export function ResponseDraft({ model, proposal, run }: ResponseDraftProps) {
  const draft = model.draft;
  const message = messagePlanFrom(proposal);
  if (draft === null && message === null) {
    return (
      <div {...tourAnchorProps('case.communication')}>
        <Feedback variant="empty" title="No response draft yet" testId="customer-response-empty">
          The workflow has not composed a response. Missing context stays a visible wait or
          escalation; the browser does not draft or approve a substitute message.
        </Feedback>
      </div>
    );
  }
  return (
    <div className="nexus-stack" data-testid="customer-communication" {...tourAnchorProps('case.communication')}>
      {draft !== null ? (
        <section className="nexus-panel" aria-labelledby="customer-draft-heading">
          <div className="nexus-panel__header">
            <h2 id="customer-draft-heading">Response draft</h2>
            <StatusBadge tone="info">Model phrasing only</StatusBadge>
          </div>
          <div data-testid="customer-response-draft">
            <p className="nexus-fact__label">interpretation · subject</p>
            <h3>{draft.subject}</h3>
            <p>{draft.intro}</p>
            <p>{draft.closing}</p>
          </div>
          <p className="nexus-hint">
            The model wrote only this subject, introduction and closing. Every material status,
            date, quantity and money value below is a server-formatted verified claim.
          </p>
          <ul className="nexus-detail-list" data-testid="customer-claims">
            {draft.claims.map((claim) => (
              <li key={claim.claimId}>
                <p className="nexus-fact__label">verified_claim · {claim.kind}</p>
                <p>{claim.text}</p>
                {claim.evidenceIds.length > 0 ? (
                  <p className="nexus-hint">Evidence: {claim.evidenceIds.join(', ')}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="nexus-panel" aria-labelledby="customer-message-heading">
        <div className="nexus-panel__header">
          <h2 id="customer-message-heading">Protected communication</h2>
          {proposal === null ? (
            <StatusBadge tone="neutral">No plan</StatusBadge>
          ) : (
            <StatusBadge tone={proposal.proposal.status === 'approved' ? 'success' : 'review'}>
              proposal {proposal.proposal.status}
            </StatusBadge>
          )}
        </div>
        <p data-testid="customer-message-state">{deliveryState(proposal, run)}</p>
        {message === null ? (
          <Feedback variant="read-only" title="No customer message item">
            This plan contains no customer communication. Nothing is sent automatically.
          </Feedback>
        ) : (
          <div data-testid="customer-message-plan">
            <dl className="nexus-detail-list">
              <div>
                <dt>Recipient</dt>
                <dd>
                  <code>{message.recipient}</code>
                </dd>
              </div>
              <div>
                <dt>Channel</dt>
                <dd>{message.channel}</dd>
              </div>
              <div>
                <dt>Subject</dt>
                <dd>{message.subject}</dd>
              </div>
              <div>
                <dt>Plan revision</dt>
                <dd>
                  <code data-testid="customer-message-hash">
                    {proposal?.revision.planHash.slice(0, 16)}…
                  </code>
                </dd>
              </div>
            </dl>
            <div className="nexus-fact-list">
              {message.parts.map((part, index) => (
                <article className="nexus-fact" key={`${part.kind}-${index}`}>
                  <p className="nexus-fact__label">{part.kind.replaceAll('_', ' ')}</p>
                  <p>{part.text}</p>
                </article>
              ))}
            </div>
          </div>
        )}
        <p className="nexus-hint">
          Approval is a decision on the immutable typed revision in the approval center. This panel
          has no approve control and never treats generated text as authorization.
        </p>
      </section>
    </div>
  );
}
