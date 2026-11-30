import {
  CustomerClaimSchema,
  CustomerInvestigationSchema,
  type CustomerClaim,
  type CustomerInvestigation,
  type Evidence,
} from '@nexus/contracts';

/**
 * Scenario-C presentation model. Everything here is read from persisted
 * evidence; the browser never derives an identity, amount or eligibility rule.
 */
export interface CustomerIdentityView {
  readonly id: string;
  readonly reference: string;
  readonly name: string;
  readonly status: string;
  readonly version: number;
}

export interface CustomerOrderLineView {
  readonly lineId: string;
  readonly lineNumber: number;
  readonly productId: string;
  readonly productSku: string;
  readonly quantity: number;
  readonly returnedQuantity: number;
  readonly damagedQuantity: number;
  readonly replacedQuantity: number;
}

export interface CustomerOrderView {
  readonly id: string;
  readonly reference: string;
  readonly status: string;
  readonly version: number;
  readonly promisedDeliveryAt: string;
  readonly shippedAt: string | null;
  readonly deliveredAt: string | null;
  readonly contractualPenaltyDailyMinor: string | null;
  readonly contractualPenaltyCapMinor: string | null;
  readonly lines: readonly CustomerOrderLineView[];
}

export interface CustomerBillingView {
  readonly reportId: string;
  readonly reportHash: string;
  readonly invoiceId: string;
  readonly invoiceVersion: number;
  readonly amountMinor: string;
}

export interface CustomerDraftView {
  readonly subject: string;
  readonly intro: string;
  readonly closing: string;
  readonly claims: readonly {
    readonly claimId: string;
    readonly kind: string;
    readonly value: string;
    readonly text: string;
    readonly evidenceIds: readonly string[];
  }[];
}

export interface CustomerModel {
  readonly claim: CustomerClaim | null;
  readonly investigation: CustomerInvestigation | null;
  readonly customer: CustomerIdentityView | null;
  readonly order: CustomerOrderView | null;
  readonly billing: CustomerBillingView | null;
  readonly draft: CustomerDraftView | null;
  readonly linkedEvidenceIds: readonly string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function identity(value: unknown): CustomerIdentityView | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const id = text(source['id']);
  const reference = text(source['reference']);
  const name = text(source['name']);
  const status = text(source['status']);
  const version = numeric(source['version']);
  if (id === null || reference === null || name === null || status === null || version === null) {
    return null;
  }
  return { id, reference, name, status, version };
}

function orderLines(value: unknown): CustomerOrderLineView[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    const source = record(entry);
    if (source === null) {
      return [];
    }
    const lineId = text(source['lineId']);
    const lineNumber = numeric(source['lineNumber']);
    const productId = text(source['productId']);
    const productSku = text(source['productSku']);
    const quantity = numeric(source['quantity']);
    const returnedQuantity = numeric(source['returnedQuantity']) ?? 0;
    const damagedQuantity = numeric(source['damagedQuantity']) ?? 0;
    const replacedQuantity = numeric(source['replacedQuantity']) ?? 0;
    if (
      lineId === null ||
      lineNumber === null ||
      productId === null ||
      productSku === null ||
      quantity === null
    ) {
      return [];
    }
    return [
      {
        lineId,
        lineNumber,
        productId,
        productSku,
        quantity,
        returnedQuantity,
        damagedQuantity,
        replacedQuantity,
      },
    ];
  });
}

function order(value: unknown): CustomerOrderView | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const id = text(source['id']);
  const reference = text(source['reference']);
  const status = text(source['status']);
  const version = numeric(source['version']);
  const promisedDeliveryAt = text(source['promisedDeliveryAt']);
  if (
    id === null ||
    reference === null ||
    status === null ||
    version === null ||
    promisedDeliveryAt === null
  ) {
    return null;
  }
  return {
    id,
    reference,
    status,
    version,
    promisedDeliveryAt,
    shippedAt: text(source['shippedAt']),
    deliveredAt: text(source['deliveredAt']),
    contractualPenaltyDailyMinor: text(source['contractualPenaltyDailyMinor']),
    contractualPenaltyCapMinor: text(source['contractualPenaltyCapMinor']),
    lines: orderLines(source['lines']),
  };
}

function billing(value: unknown): CustomerBillingView | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const reportId = text(source['reportId']);
  const reportHash = text(source['reportHash']);
  const invoiceId = text(source['invoiceId']);
  const invoiceVersion = numeric(source['invoiceVersion']);
  const amountMinor = text(source['amountMinor']);
  if (
    reportId === null ||
    reportHash === null ||
    invoiceId === null ||
    invoiceVersion === null ||
    amountMinor === null
  ) {
    return null;
  }
  return { reportId, reportHash, invoiceId, invoiceVersion, amountMinor };
}

function draft(value: unknown): CustomerDraftView | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const subject = text(source['subject']);
  const intro = text(source['intro']);
  const closing = text(source['closing']);
  if (subject === null || intro === null || closing === null) {
    return null;
  }
  const claims = Array.isArray(source['claims'])
    ? source['claims'].flatMap((entry) => {
        const claim = record(entry);
        if (claim === null) {
          return [];
        }
        const claimId = text(claim['claimId']);
        const kind = text(claim['kind']);
        const claimValue = text(claim['value']);
        const claimText = text(claim['text']);
        if (claimId === null || kind === null || claimValue === null || claimText === null) {
          return [];
        }
        return [
          {
            claimId,
            kind,
            value: claimValue,
            text: claimText,
            evidenceIds: Array.isArray(claim['evidenceIds'])
              ? claim['evidenceIds'].filter((id): id is string => typeof id === 'string')
              : [],
          },
        ];
      })
    : [];
  return { subject, intro, closing, claims };
}

/**
 * Parse only the supported C evidence artifacts from a bounded evidence list.
 * A malformed artifact is ignored rather than partially trusted.
 */
export function customerModelFrom(evidence: readonly Evidence[]): CustomerModel {
  let claim: CustomerClaim | null = null;
  let investigation: CustomerInvestigation | null = null;
  let customer: CustomerIdentityView | null = null;
  let orderView: CustomerOrderView | null = null;
  let billingView: CustomerBillingView | null = null;
  let draftView: CustomerDraftView | null = null;
  let linkedEvidenceIds: readonly string[] = [];

  for (const entry of evidence) {
    const facts = record(entry.capturedFacts);
    if (facts === null) {
      continue;
    }
    const artifact = text(facts['artifact']);
    if (artifact === 'customer_investigation') {
      const parsedClaim = CustomerClaimSchema.safeParse(facts['claim']);
      if (parsedClaim.success) {
        claim = claim ?? parsedClaim.data;
      }
      const parsedInvestigation = CustomerInvestigationSchema.safeParse(facts['investigation']);
      if (parsedInvestigation.success) {
        investigation = parsedInvestigation.data;
      }
      customer = customer ?? identity(facts['customer']);
      orderView = orderView ?? order(facts['order']);
      billingView = billingView ?? billing(facts['billing']);
      if (Array.isArray(facts['linkedEvidenceIds'])) {
        linkedEvidenceIds = facts['linkedEvidenceIds'].filter(
          (id): id is string => typeof id === 'string',
        );
      }
    } else if (artifact === 'customer_claim_snapshot') {
      const parsedClaim = CustomerClaimSchema.safeParse(facts['claim']);
      if (parsedClaim.success) {
        claim = claim ?? parsedClaim.data;
      }
    } else if (artifact === 'customer_response') {
      draftView = draftView ?? draft(facts);
    }
  }

  return {
    claim,
    investigation,
    customer,
    order: orderView,
    billing: billingView,
    draft: draftView,
    linkedEvidenceIds,
  };
}

export function isCustomerArtifactEvidence(evidence: readonly Evidence[]): boolean {
  return evidence.some((entry) => {
    const facts = record(entry.capturedFacts);
    const artifact = facts === null ? null : text(facts['artifact']);
    return (
      artifact === 'customer_investigation' ||
      artifact === 'customer_claim_snapshot' ||
      artifact === 'customer_response'
    );
  });
}
