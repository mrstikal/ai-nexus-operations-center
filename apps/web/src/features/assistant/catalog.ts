import {
  CUSTOMER_INTENTS,
  type ActionPlanItem,
  type ActionProposalDetail,
  type AssistantCitation,
  type ReconciliationReport,
  type RunDetail,
  type SupplyCalculationResult,
  type UiDescriptor,
  type UiField,
  UiDescriptorSchema,
} from '@nexus/contracts';

type ClarificationFormDescriptor = Extract<UiDescriptor, { kind: 'clarification_form' }>;

const SUPPLY_FIELDS: readonly { readonly key: string; readonly label: string; readonly hint?: string }[] =
  [
    { key: 'supplier_name', label: 'Supplier name' },
    { key: 'purchase_order_number', label: 'Purchase order number' },
    { key: 'delivery_date', label: 'Delivery date' },
    { key: 'revised_quantity', label: 'Revised quantity', hint: 'Whole units, if known.' },
    { key: 'delay_tolerated_until', label: 'Delay tolerated until' },
  ];

const CUSTOMER_TEXT_FIELDS: readonly { readonly key: string; readonly label: string }[] = [
  { key: 'message', label: 'Customer message' },
  { key: 'customer_reference', label: 'Customer reference' },
  { key: 'order_reference', label: 'Order reference' },
  { key: 'request_reference', label: 'Request reference' },
  { key: 'requested_quantity', label: 'Requested quantity' },
  { key: 'address_line1', label: 'Address line 1' },
  { key: 'address_line2', label: 'Address line 2' },
  { key: 'address_city', label: 'City' },
  { key: 'address_postal_code', label: 'Postal code' },
  { key: 'address_country_code', label: 'Country code' },
];

const CUSTOMER_INTENT_LABELS: Record<(typeof CUSTOMER_INTENTS)[number], string> = {
  delivery_status: 'Delivery status',
  late_delivery: 'Late delivery',
  damaged_item: 'Damaged item',
  return: 'Return',
  billing_discrepancy: 'Billing discrepancy',
  address_change: 'Address change',
  unsupported: 'Unsupported request',
};

const PAYLOAD_LABELS: Record<ActionPlanItem['payload']['kind'], string> = {
  'case.add_internal_note': 'Add internal note',
  'enterprise.create_purchase_order': 'Create purchase order',
  'enterprise.send_message': 'Send message',
  'enterprise.mark_invoice_reconciled': 'Mark invoice reconciled',
  'enterprise.hold_invoice': 'Hold invoice',
  'enterprise.post_goods_receipt': 'Post goods receipt',
  'enterprise.create_replacement_shipment': 'Create replacement shipment',
  'enterprise.create_return_authorization': 'Create return authorization',
  'enterprise.create_credit_note_draft': 'Create credit-note draft',
  'enterprise.change_delivery_address': 'Change delivery address',
};

/**
 * Converts untrusted display data into bounded plain text. React would escape
 * it anyway; this keeps the closed descriptor contract honest as well.
 */
function plain(value: unknown, maxLength: number): string | null {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      return null;
    }
  }
  const cleaned = [...text]
    .map((character) => {
      if (character === '<') {
        return '‹';
      }
      if (character === '>') {
        return '›';
      }
      const code = character.charCodeAt(0);
      return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127
        ? ' '
        : character;
    })
    .join('')
    .trim();
  if (cleaned === '') {
    return null;
  }
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function clarificationFields(run: RunDetail): UiField[] {
  const customer = run.definitionName.startsWith('customer');
  if (customer) {
    const fields: UiField[] = [
      {
        control: 'enum',
        key: 'intent',
        label: 'Intent',
        required: false,
        options: CUSTOMER_INTENTS.map((intent) => ({
          value: intent,
          label: CUSTOMER_INTENT_LABELS[intent],
        })),
      },
    ];
    for (const field of CUSTOMER_TEXT_FIELDS) {
      fields.push({
        control: 'text',
        key: field.key,
        label: field.label,
        required: false,
        maxLength: 5000,
      });
    }
    return fields;
  }
  return SUPPLY_FIELDS.map((field) => ({
    control: 'text' as const,
    key: field.key,
    label: field.label,
    required: false,
    maxLength: 5000,
  }));
}

export interface AssistantDescriptorInput {
  readonly caseId: string;
  readonly run: RunDetail | null;
  readonly proposal: ActionProposalDetail | null;
  readonly calculation: SupplyCalculationResult | null;
  readonly reconciliation: ReconciliationReport | null;
  readonly citations: readonly AssistantCitation[];
}

function clarificationDescriptor(
  caseId: string,
  run: RunDetail | null,
): ClarificationFormDescriptor | null {
  if (run === null || run.waitReason?.kind !== 'human_input') {
    return null;
  }
  return {
    kind: 'clarification_form',
    title: 'Missing information',
    fields: clarificationFields(run),
    submitAction: { action: 'request_clarification', targetId: caseId },
  };
}

function approvalSummaryDescriptor(
  proposal: ActionProposalDetail | null,
): UiDescriptor | null {
  if (proposal === null || proposal.revision.items.length === 0) {
    return null;
  }
  if (proposal.revision.requiredRoles.length === 0) {
    return null;
  }
  return {
    kind: 'approval_summary',
    title: 'Current proposal',
    proposalId: proposal.proposal.id,
    actionRevisionId: proposal.revision.id,
    planHash: proposal.revision.planHash,
    requiredRoles: proposal.revision.requiredRoles,
    aggregateImpact: proposal.revision.aggregateImpact,
    items: proposal.revision.items.slice(0, 6).map((item) => ({
      itemId: item.itemId,
      label: `${PAYLOAD_LABELS[item.payload.kind]} · ${item.target.type}`,
      amountMinor: null,
    })),
    actions: [
      { action: 'approve' as const, targetId: proposal.revision.id },
      { action: 'reject' as const, targetId: proposal.revision.id },
    ],
  };
}

function alternativesDescriptor(
  calculation: SupplyCalculationResult | null,
): UiDescriptor | null {
  if (calculation === null) {
    return null;
  }
  const options = calculation.optionSets
    .flatMap((set) => set.options)
    .sort((left, right) => left.rank - right.rank)
    .slice(0, 12);
  if (options.length === 0) {
    return null;
  }
  const rejectedReasons: string[] = [];
  for (const set of calculation.optionSets) {
    for (const rejected of set.rejectedOptions) {
      const reason = plain(
        `${rejected.reasonCode} · ${rejected.supplierIds.length} supplier(s) · deadline ${rejected.deadline}`,
        1000,
      );
      if (reason !== null) {
        rejectedReasons.push(reason);
      }
    }
  }
  return {
    kind: 'alternatives_table',
    title: 'Alternative procurement options',
    columns: [
      { key: 'rank', label: 'Rank' },
      { key: 'suppliers', label: 'Suppliers' },
      { key: 'arrival', label: 'Latest arrival' },
      { key: 'goods', label: 'Goods minor' },
      { key: 'expedite', label: 'Expedite minor' },
      { key: 'commitment', label: 'Additional commitment minor' },
    ],
    rows: options.map((option) => [
      option.rank,
      plain(option.suppliers.map((supplier) => supplier.supplierReference).join(', '), 500),
      plain(option.latestArrivalAt, 100),
      option.goodsTotalMinor,
      option.expediteTotalMinor,
      option.additionalCommitmentMinor,
    ]),
    rejectedReasons: rejectedReasons.slice(0, 50),
  };
}

function discrepancyDescriptor(
  reconciliation: ReconciliationReport | null,
): UiDescriptor | null {
  if (reconciliation === null) {
    return null;
  }
  return {
    kind: 'discrepancy_list',
    title: 'Reconciliation discrepancies',
    items: reconciliation.discrepancies.slice(0, 100).flatMap((entry) => {
      const label = plain(entry.message, 500);
      if (label === null) {
        return [];
      }
      const detail = plain(
        `Expected ${JSON.stringify(entry.expected)} · observed ${JSON.stringify(entry.observed)} · difference ${JSON.stringify(entry.difference)} · ${entry.requiredResolution}`,
        2000,
      );
      return [
        {
          code: entry.ruleId,
          label,
          detail,
        },
      ];
    }),
  };
}

function evidenceDescriptor(
  citations: readonly AssistantCitation[],
): UiDescriptor | null {
  if (citations.length === 0) {
    return null;
  }
  return {
    kind: 'evidence_list',
    title: 'Sources used by the assistant',
    items: citations.slice(0, 10).map((citation) => ({
      evidenceId: citation.evidenceId,
      label: citation.label,
      action: { action: 'open_evidence' as const, targetId: citation.evidenceId },
    })),
  };
}

/**
 * Builds the closed descriptor catalog from authoritative server data already
 * loaded for the case. The assistant's free-form text contributes only its
 * validated citations; it never supplies a descriptor, field list or action.
 * Every candidate is re-validated and invalid cards are skipped.
 */
export function buildAssistantDescriptors(
  input: AssistantDescriptorInput,
): UiDescriptor[] {
  const candidates: unknown[] = [
    clarificationDescriptor(input.caseId, input.run),
    approvalSummaryDescriptor(input.proposal),
    alternativesDescriptor(input.calculation),
    discrepancyDescriptor(input.reconciliation),
    evidenceDescriptor(input.citations),
  ];
  const descriptors: UiDescriptor[] = [];
  for (const candidate of candidates) {
    if (candidate === null) {
      continue;
    }
    const parsed = UiDescriptorSchema.safeParse(candidate);
    if (parsed.success) {
      descriptors.push(parsed.data);
    }
  }
  return descriptors;
}
