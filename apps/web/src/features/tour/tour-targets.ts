import {
  CaseTabSchema,
  CustomerTemplateIdSchema,
  DemoScenarioIdSchema,
  UuidSchema,
  isTourAnchorAllowedForTarget,
  type CustomerTemplateId,
  type DemoTourStep,
  type TourAnchorId,
  type TourTarget,
} from '@nexus/contracts';

/**
 * Runtime record identities used to turn a symbolic tour target into a
 * concrete, validated destination. Every value is nullable: a step may be
 * inspected before its workflow record exists yet.
 */
export interface TourTargetBinding {
  readonly caseId: string | null;
  readonly documentId: string | null;
  readonly proposalId: string | null;
  readonly customerTemplateId: string | null;
  /** Template variants the active tour admits; empty for non-customer tours. */
  readonly customerTemplateIds?: readonly CustomerTemplateId[];
}

export type ResolvedTourTarget =
  | {
      readonly kind: 'available';
      readonly path: string;
      readonly anchorId: TourAnchorId | null;
      readonly anchorKey: string | null;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
      readonly prerequisiteStepId: string | null;
    };

function unavailable(reason: string): ResolvedTourTarget {
  return { kind: 'unavailable', reason, prerequisiteStepId: null };
}

function validUuid(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const parsed = UuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function validCustomerTemplate(value: string | null): CustomerTemplateId | null {
  if (value === null) {
    return null;
  }
  const parsed = CustomerTemplateIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The manifest orders anchors from a general region to a specific control.
 * Prefer the first specific anchor so a case step points at its real panel,
 * while a step that only declares `case.tab` keeps pointing at the tab bar.
 */
function resolveAnchor(
  step: DemoTourStep,
  target: TourTarget,
  templateId: CustomerTemplateId | null,
): { anchorId: TourAnchorId | null; anchorKey: string | null } {
  const allowed = step.anchors.filter((anchorId) =>
    isTourAnchorAllowedForTarget(anchorId, target),
  );
  const anchorId = allowed.find((id) => id !== 'case.tab') ?? allowed[0] ?? null;
  if (anchorId === null) {
    return { anchorId: null, anchorKey: null };
  }
  let anchorKey: string | null = null;
  if (anchorId === 'case.tab' && target.screen === 'case') {
    anchorKey = target.tab;
  } else if (anchorId === 'demo.scenario.launch' && target.screen === 'demo.catalog') {
    anchorKey = target.scenarioId ?? null;
  } else if (anchorId === 'demo.customer.template') {
    anchorKey =
      target.screen === 'demo.customer'
        ? (target.customerTemplateId ?? templateId)
        : templateId;
  }
  return { anchorId, anchorKey };
}

/**
 * Resolve one authored step into an exact application path. Paths are built
 * only from closed target screens, validated enums and UUID-checked binding
 * ids; manifest data can never supply an arbitrary URL, selector or query key.
 */
export function resolveTourTarget(
  step: DemoTourStep,
  binding: TourTargetBinding,
): ResolvedTourTarget {
  const target = step.target;
  const templateId = validCustomerTemplate(binding.customerTemplateId);
  const anchor = resolveAnchor(step, target, templateId);

  switch (target.screen) {
    case 'dashboard':
      return {
        kind: 'available',
        path: '/',
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    case 'demo.catalog': {
      if (target.scenarioId === undefined) {
        return {
          kind: 'available',
          path: '/demo#demo-catalog',
          anchorId: anchor.anchorId,
          anchorKey: anchor.anchorKey,
        };
      }
      const scenario = DemoScenarioIdSchema.safeParse(target.scenarioId);
      if (!scenario.success) {
        return unavailable('The tour step names an unknown demo scenario.');
      }
      return {
        kind: 'available',
        path: `/demo#demo-scenario-${scenario.data}`,
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey ?? scenario.data,
      };
    }
    case 'demo.customer': {
      if (target.customerTemplateId !== undefined) {
        const authored = CustomerTemplateIdSchema.safeParse(
          target.customerTemplateId,
        );
        if (!authored.success) {
          return unavailable('The tour step names an unknown customer template.');
        }
      }
      return {
        kind: 'available',
        path: '/demo#customer-launch-panel',
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    }
    case 'approvals.queue': {
      return {
        kind: 'available',
        path: '/approvals',
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    }
    case 'approvals.proposal': {
      const proposalId = validUuid(binding.proposalId);
      if (proposalId === null) {
        return unavailable('No valid approval proposal is bound to this step yet.');
      }
      const query = new URLSearchParams({ proposal: proposalId });
      return {
        kind: 'available',
        path: `/approvals?${query.toString()}`,
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    }
    case 'case': {
      const caseId = validUuid(binding.caseId);
      if (caseId === null) {
        return unavailable('No valid case is bound to this step yet.');
      }
      const tab = CaseTabSchema.safeParse(target.tab);
      if (!tab.success) {
        return unavailable('The tour step names an unknown case tab.');
      }
      const query = new URLSearchParams({ tab: tab.data });
      if (
        templateId !== null &&
        (binding.customerTemplateIds === undefined ||
          binding.customerTemplateIds.includes(templateId))
      ) {
        query.set('customerTemplate', templateId);
      }
      return {
        kind: 'available',
        path: `/cases/${caseId}?${query.toString()}`,
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    }
    case 'document': {
      const documentId = validUuid(binding.documentId);
      if (documentId === null) {
        return unavailable('No valid document is bound to this step yet.');
      }
      return {
        kind: 'available',
        path: `/documents/${documentId}`,
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    }
    case 'cases.list':
      return {
        kind: 'available',
        path: '/cases',
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    case 'documents.list':
      return {
        kind: 'available',
        path: '/documents',
        anchorId: anchor.anchorId,
        anchorKey: anchor.anchorKey,
      };
    default:
      return unavailable('The tour step names an unsupported destination.');
  }
}
