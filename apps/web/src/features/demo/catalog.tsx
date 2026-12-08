import Link from 'next/link';
import type {
  DemoCatalogResponse,
  DemoCatalogScenario,
  DemoFamily,
  DemoVariant,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatUtcTimestamp } from '../cases/format';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';

const FAMILY_ORDER: readonly DemoFamily[] = ['A', 'B', 'C', 'Safety', 'Recovery'];

const FAMILY_LABELS: Record<DemoFamily, string> = {
  A: 'A · Supply exception',
  B: 'B · Invoice reconciliation',
  C: 'C · Customer request',
  Safety: 'Safety rejection',
  Recovery: 'Recovery and failure',
};

const KIND_LABELS: Record<DemoVariant['variantKind'], string> = {
  automatic: 'Automatic replay or deterministic rule',
  rejection: 'Rejection demonstration',
  guided_fault: 'Guided fault · owned harness',
};

function launchTone(
  scenario: DemoCatalogScenario,
): 'success' | 'review' | 'danger' | 'neutral' | 'info' {
  const status = scenario.latestLaunch;
  if (status === null) {
    return 'neutral';
  }
  if (status.runStatus === null) {
    return 'info';
  }
  switch (status.runStatus) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'cancelled':
      return 'danger';
    case 'waiting_approval':
    case 'waiting_input':
    case 'waiting_dependency':
    case 'blocked':
    case 'budget_exhausted':
      return 'review';
    default:
      return 'info';
  }
}

function launchLabel(scenario: DemoCatalogScenario): string {
  const status = scenario.latestLaunch;
  if (status === null) {
    return 'Not launched';
  }
  if (status.runStatus === null) {
    return 'Launch queued; the worker has not started this case yet.';
  }
  return `Run ${status.runStatus.replaceAll('_', ' ')} · case ${status.caseStatus.replaceAll('_', ' ')}`;
}

function ScenarioCard({
  scenario,
  sandboxId,
  canLaunch,
  pendingId,
  onLaunch,
}: {
  readonly scenario: DemoCatalogScenario;
  readonly sandboxId: string;
  readonly canLaunch: boolean;
  readonly pendingId: string | null;
  readonly onLaunch: (scenario: DemoCatalogScenario, admissionId: string) => void;
}) {
  return (
    <article
      className="nexus-card"
      data-testid={`demo-scenario-${scenario.id}`}
      id={`demo-scenario-${scenario.id}`}
      aria-labelledby={`demo-${scenario.id}-title`}
      {...tourAnchorProps('demo.scenario.launch', scenario.id)}
    >
      <div className="nexus-card__header">
        <h2 id={`demo-${scenario.id}-title`}>{scenario.title}</h2>
        <StatusBadge tone={launchTone(scenario)}>
          {scenario.latestLaunch === null ? 'Fresh scenario' : 'Launched'}
        </StatusBadge>
      </div>
      <p>{scenario.description}</p>
      <dl className="nexus-detail-list">
        <div>
          <dt>Expected situation</dt>
          <dd data-testid="demo-expected">{scenario.expectedSituation}</dd>
        </div>
        <div>
          <dt>AI and deterministic capabilities</dt>
          <dd>
            <ul>
              {scenario.capabilities.map((capability) => (
                <li key={capability}>{capability}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>Catalog variants</dt>
          <dd>
            {scenario.variantIds.map((variantId) => (
              <code key={variantId}>{variantId} </code>
            ))}
          </dd>
        </div>
        <div>
          <dt>Input document</dt>
          <dd>
            {scenario.document.filename} · {scenario.document.mediaType}
          </dd>
        </div>
        <div>
          <dt>Fixture target</dt>
          <dd>
            {scenario.supplierName} · {scenario.purchaseOrderReference}
          </dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd data-testid="demo-cost">{scenario.cost.label}</dd>
        </div>
        <div>
          <dt>Latest launch</dt>
          <dd data-testid="demo-launch-status">
            {launchLabel(scenario)}
            {scenario.latestLaunch === null ? null : (
              <>
                {' '}
                <Link href={`/cases/${scenario.latestLaunch.caseId}`}>
                  Open case {scenario.latestLaunch.caseId}
                </Link>
              </>
            )}
          </dd>
        </div>
      </dl>
      {scenario.unavailableReason !== null ? (
        <Feedback variant="read-only" title="Fixture unavailable">
          {scenario.unavailableReason}
        </Feedback>
      ) : scenario.launchState !== 'fresh' && scenario.launchMessage !== null ? (
        <div data-testid={`demo-used-${scenario.id}`}>
          <Feedback variant="read-only" title="Sandbox fixture already used">
            {scenario.launchMessage}
          </Feedback>
          <div className="nexus-form-actions">
            <button
              className="nexus-button"
              data-testid={`demo-launch-${scenario.id}`}
              disabled
              type="button"
            >
              Reset required (F56)
            </button>
            <span className="nexus-hint">
              A successful launcher never resets mutable fixture records; the safe reset flow is a
              separate later stage.
            </span>
          </div>
        </div>
      ) : (
        <div className="nexus-stack">
          <div className="nexus-form-actions">
            <span className="nexus-hint">
              A successful launcher never resets mutable fixture records. Relaunching the same
              scenario conflicts until the F56 reset flow retires this sandbox.
            </span>
          </div>
          <ExecutionAdmissionControls
            disabled={!canLaunch || pendingId !== null || !scenario.launchable}
            inputParts={[
              'demo-launch',
              sandboxId,
              scenario.id,
              scenario.document.sha256,
              scenario.operationKind,
            ]}
            launchTestId={`demo-launch-${scenario.id}`}
            onLaunch={(input: ExecutionLaunchInput) => onLaunch(scenario, input.admissionId)}
            operationKind={scenario.operationKind}
            pending={pendingId === scenario.id}
            requiredCapabilities={scenario.capabilities}
          />
        </div>
      )}
    </article>
  );
}

function VariantCard({ variant }: { readonly variant: DemoVariant }) {
  return (
    <article
      className="nexus-card"
      data-testid={`demo-variant-${variant.id}`}
      id={`demo-variant-${variant.id}`}
    >
      <div className="nexus-card__header">
        <h3>{variant.title}</h3>
        <StatusBadge tone={variant.variantKind === 'rejection' ? 'review' : 'info'}>
          {variant.id}
        </StatusBadge>
      </div>
      <p>{variant.expectedSituation}</p>
      <dl className="nexus-detail-list">
        <div>
          <dt>Expected safe outcome</dt>
          <dd>{variant.expectedSafeOutcome}</dd>
        </div>
        <div>
          <dt>Kind</dt>
          <dd>{KIND_LABELS[variant.variantKind]}</dd>
        </div>
        <div>
          <dt>Required capabilities</dt>
          <dd>
            <ul>
              {variant.requiredCapabilities.map((capability) => (
                <li key={capability}>{capability}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>Fixture and harness sources</dt>
          <dd>
            <ul>
              {variant.sourceFixtures.map((source) => (
                <li key={source.id}>
                  <code>{source.id}</code> · <code>{source.path}</code>
                  {source.sha256 === null ? '' : ` · sha256 ${source.sha256.slice(0, 12)}…`}
                </li>
              ))}
            </ul>
          </dd>
        </div>
        {variant.launchScenarioIds.length > 0 ? (
          <div>
            <dt>Complete launcher path</dt>
            <dd>
              {variant.launchScenarioIds.map((scenarioId) => (
                <a key={scenarioId} href={`#demo-scenario-${scenarioId}`}>
                  {scenarioId}{' '}
                </a>
              ))}
            </dd>
          </div>
        ) : null}
        {variant.customerTemplateIds.length > 0 ? (
          <div>
            <dt>Customer intake variants</dt>
            <dd>
              {variant.customerTemplateIds.map((templateId) => (
                <code key={templateId}>{templateId} </code>
              ))}
              <span className="nexus-hint">
                Created through the ordinary customer request launcher below; the claim is typed
                operator input, not approved by the template.
              </span>
            </dd>
          </div>
        ) : null}
        {variant.manualSteps.length > 0 ? (
          <div>
            <dt>Owned guided steps</dt>
            <dd>
              <ol>
                {variant.manualSteps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </dd>
          </div>
        ) : null}
      </dl>
    </article>
  );
}

export interface DemoCatalogPanelProps {
  readonly data: DemoCatalogResponse;
  readonly canLaunch: boolean;
  readonly pendingId: string | null;
  readonly onLaunch: (scenario: DemoCatalogScenario, admissionId: string) => void;
}

export function DemoCatalogPanel({
  data,
  canLaunch,
  pendingId,
  onLaunch,
}: DemoCatalogPanelProps) {
  const byFamily = new Map<DemoFamily, DemoVariant[]>();
  for (const family of FAMILY_ORDER) {
    byFamily.set(
      family,
      data.variants.filter((variant) => variant.family === family),
    );
  }

  return (
    <section
      className="nexus-stack"
      aria-labelledby="demo-catalog-heading"
      data-testid="demo-launcher"
      id="demo-catalog"
      {...tourAnchorProps('demo.catalog')}
    >
      <div className="nexus-page-heading">
        <p className="nexus-eyebrow">Scenario catalog</p>
        <h1 id="demo-catalog-heading">Launch a scenario</h1>
        <p className="nexus-lede">
          Start a supply, reconciliation or customer request without a CLI. A launch creates a new
          case through the ordinary intake and document services; A and B attach their checked-in
          source document, while C creates a case whose exact claim is operator intake. Replay is
          network-free; live requires the per-operation admission shown on each card.
        </p>
      </div>

      <div className="nexus-toolbar" role="status" aria-live="polite">
        <StatusBadge tone="info">Explicit mode per launch</StatusBadge>
        <span className="nexus-hint" data-testid="demo-business-date">
          Simulated business date: {formatUtcTimestamp(data.businessDate)}
        </span>
        {!canLaunch ? (
          <StatusBadge tone="neutral">Launch requires the operator role</StatusBadge>
        ) : null}
      </div>

      <div className="nexus-card-grid">
        {data.scenarios.map((scenario) => (
          <ScenarioCard
            key={scenario.id}
            scenario={scenario}
            sandboxId={data.sandbox?.id ?? 'no-sandbox'}
            canLaunch={canLaunch}
            pendingId={pendingId}
            onLaunch={onLaunch}
          />
        ))}
      </div>

      <section className="nexus-stack" aria-labelledby="demo-variants-heading" data-testid="demo-variants">
        <div className="nexus-panel__header">
          <div>
            <p className="nexus-eyebrow">Section 8.2 catalog</p>
            <h2 id="demo-variants-heading">Every normal and exceptional variant</h2>
          </div>
          <StatusBadge tone="neutral">{data.variants.length} registered variants</StatusBadge>
        </div>
        <p className="nexus-hint">
          Each entry names its checked-in fixture or owned harness source and the safe outcome to
          expect. A variant is not a promise of a successful resolution: infeasible, ambiguous,
          rejected and partial outcomes are first-class demonstrations.
        </p>
        {FAMILY_ORDER.map((family) => {
          const variants = byFamily.get(family) ?? [];
          if (variants.length === 0) {
            return null;
          }
          return (
            <section
              className="nexus-stack"
              key={family}
              aria-labelledby={`demo-family-${family}`}
              data-testid={`demo-family-${family}`}
            >
              <div className="nexus-panel__header">
                <h3 id={`demo-family-${family}`}>{FAMILY_LABELS[family]}</h3>
                <StatusBadge tone="neutral">{variants.length}</StatusBadge>
              </div>
              <div className="nexus-card-grid">
                {variants.map((variant) => (
                  <VariantCard key={variant.id} variant={variant} />
                ))}
              </div>
            </section>
          );
        })}
      </section>

      <div className="nexus-panel" data-testid="demo-security">
        <div className="nexus-panel__header">
          <h2>Expected safety rejections</h2>
          <StatusBadge tone="neutral">Not launchable</StatusBadge>
        </div>
        <p className="nexus-hint">
          The manifest binds these safety fixtures to their existing server-side rejection paths.
          The launcher never sends them to a workflow or simulator command.
        </p>
        <ul>
          {data.securityVariants.map((variant) => (
            <li key={variant.id}>
              <strong>{variant.title}</strong> (<code>{variant.id}</code>) — expected outcome:{' '}
              {variant.expectedOutcome}; sha256 {variant.sha256.slice(0, 12)}…
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
