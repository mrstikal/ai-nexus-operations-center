'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CUSTOMER_INTENTS,
  CaseHumanInputResponseSchema,
  CaseIntakeResponseSchema,
  caseIntakeAdmissionParts,
  type CustomerIntent,
  type CustomerTemplateId,
} from '@nexus/contracts';
import { Feedback, StatusBadge, TextAreaField, TextField } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';

interface TemplateAddress {
  readonly line1: string;
  readonly line2: string;
  readonly city: string;
  readonly postalCode: string;
  readonly countryCode: string;
}

export interface CustomerClaimTemplate {
  readonly id: CustomerTemplateId;
  readonly title: string;
  readonly description: string;
  readonly customerReference: string;
  readonly orderReference: string;
  readonly intent: CustomerIntent;
  readonly message: string;
  readonly requestedQuantity: string;
  readonly address: TemplateAddress | null;
}

/**
 * Bounded operator intake shortcuts for the three-scenario demo. They only
 * prefill a draft claim; nothing is persisted until the operator submits the
 * ordinary customer human-input fields and the workflow revalidates identity.
 */
export const CUSTOMER_CLAIM_TEMPLATES: readonly CustomerClaimTemplate[] = [
  {
    id: 'delivery-status',
    title: 'Delivery status',
    description:
      'Harborview asks about the current status of the delivered order SO-2026-2008. The workflow must use the current enterprise record, never the message text.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'delivery_status',
    message: 'Where is our order SO-2026-2008? Please confirm the current delivery status.',
    requestedQuantity: '',
    address: null,
  },
  {
    id: 'late-delivery',
    title: 'Late delivery',
    description:
      'Harborview asks which contractual position applies to SO-2026-2008. Late days and any penalty come from the deterministic context.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'late_delivery',
    message: 'Is SO-2026-2008 late? Please explain the contractual position.',
    requestedQuantity: '',
    address: null,
  },
  {
    id: 'return',
    title: 'Return authorization',
    description:
      'Harborview asks to return six units of the delivered order SO-2026-2008. Eligibility uses the recorded delivery date and the return window.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'return',
    message: 'We would like to return six units from SO-2026-2008.',
    requestedQuantity: '6',
    address: null,
  },
  {
    id: 'damaged-item',
    title: 'Damaged item escalation',
    description:
      'Harborview reports damaged units on SO-2026-2008 without a registered damage record. The workflow must escalate instead of inventing a replacement.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'damaged_item',
    message: 'Two units from SO-2026-2008 arrived damaged and we need a replacement.',
    requestedQuantity: '2',
    address: null,
  },
  {
    id: 'billing-discrepancy',
    title: 'Billing discrepancy',
    description:
      'Harborview questions an invoice on SO-2026-2008 without a linked reconciliation report. The workflow must create or reuse a bounded linked B case.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'billing_discrepancy',
    message: 'The invoice for SO-2026-2008 looks higher than expected.',
    requestedQuantity: '',
    address: null,
  },
  {
    id: 'address-change',
    title: 'Address change',
    description:
      'Northwind asks to correct the delivery address on the confirmed order SO-2026-2001 before dispatch. The exact structured address is required.',
    customerReference: 'CUS-NORTHWIND',
    orderReference: 'SO-2026-2001',
    intent: 'address_change',
    message: 'Please ship SO-2026-2001 to our new warehouse address.',
    requestedQuantity: '',
    address: {
      line1: 'Harbor Road 12',
      line2: '',
      city: 'Rotterdam',
      postalCode: '3011 AB',
      countryCode: 'NL',
    },
  },
  {
    id: 'unsupported',
    title: 'Unsupported request',
    description:
      'Harborview asks for an out-of-catalog change. The workflow must escalate with an explicit reason and no proposal.',
    customerReference: 'CUS-HARBORVIEW',
    orderReference: 'SO-2026-2008',
    intent: 'unsupported',
    message: 'Please cancel the whole order and refund us immediately.',
    requestedQuantity: '',
    address: null,
  },
  {
    id: 'unknown-customer',
    title: 'Unknown identity',
    description:
      'The inbound message names a customer reference that does not exist. The workflow must ask for the exact identity and never guess.',
    customerReference: 'CUS-DOES-NOT-EXIST',
    orderReference: '',
    intent: 'delivery_status',
    message: 'Where is my order?',
    requestedQuantity: '',
    address: null,
  },
];

const INTENT_LABELS: Record<CustomerIntent, string> = {
  delivery_status: 'Delivery status',
  late_delivery: 'Late delivery',
  damaged_item: 'Damaged item',
  return: 'Return',
  billing_discrepancy: 'Billing discrepancy',
  address_change: 'Address change',
  unsupported: 'Unsupported request',
};

interface CustomerIntakeValues {
  intent: CustomerIntent;
  message: string;
  customerReference: string;
  orderReference: string;
  requestedQuantity: string;
  line1: string;
  line2: string;
  city: string;
  postalCode: string;
  countryCode: string;
}

function initialValues(
  template: CustomerClaimTemplate | undefined,
  initialMessage: string | undefined,
): CustomerIntakeValues {
  return {
    intent: template?.intent ?? 'delivery_status',
    message: initialMessage ?? template?.message ?? '',
    customerReference: template?.customerReference ?? '',
    orderReference: template?.orderReference ?? '',
    requestedQuantity: template?.requestedQuantity ?? '',
    line1: template?.address?.line1 ?? '',
    line2: template?.address?.line2 ?? '',
    city: template?.address?.city ?? '',
    postalCode: template?.address?.postalCode ?? '',
    countryCode: template?.address?.countryCode ?? '',
  };
}

export interface CustomerRequestIntakeProps {
  readonly caseId: string;
  readonly prompt: string;
  readonly templateId: CustomerTemplateId | null;
  readonly initialMessage?: string | null;
  readonly onSubmitted: (message: string) => void;
}

export function CustomerRequestIntake({
  caseId,
  prompt,
  templateId,
  initialMessage,
  onSubmitted,
}: CustomerRequestIntakeProps) {
  const template = CUSTOMER_CLAIM_TEMPLATES.find((entry) => entry.id === templateId);
  const [values, setValues] = useState<CustomerIntakeValues>(() =>
    initialValues(template, initialMessage ?? undefined),
  );
  const [reason, setReason] = useState('Operator recorded the synthetic inbound customer request.');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function update<K extends keyof CustomerIntakeValues>(key: K, value: CustomerIntakeValues[K]): void {
    setValues((current) => ({ ...current, [key]: value }));
  }

  async function submit(): Promise<void> {
    if (pending) {
      return;
    }
    if (values.message.trim() === '') {
      setError('The customer message is required.');
      return;
    }
    if (values.customerReference.trim() === '') {
      setError('An exact customer reference is required; name similarity is never accepted.');
      return;
    }
    if (reason.trim() === '') {
      setError('A reason is required for human input.');
      return;
    }
    const fields: Array<{ field: string; value: string }> = [
      { field: 'intent', value: values.intent },
      { field: 'message', value: values.message.trim() },
      { field: 'customer_reference', value: values.customerReference.trim() },
    ];
    if (values.orderReference.trim() !== '') {
      fields.push({ field: 'order_reference', value: values.orderReference.trim() });
    }
    if (values.requestedQuantity.trim() !== '') {
      fields.push({ field: 'requested_quantity', value: values.requestedQuantity.trim() });
    }
    if (values.intent === 'address_change') {
      const addressFields: Array<[string, string]> = [
        ['address_line1', values.line1],
        ['address_line2', values.line2],
        ['address_city', values.city],
        ['address_postal_code', values.postalCode],
        ['address_country_code', values.countryCode],
      ];
      for (const [field, value] of addressFields) {
        if (value.trim() !== '') {
          fields.push({ field, value: value.trim() });
        }
      }
    }
    setPending(true);
    setError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/cases/${caseId}/input`,
        {
          method: 'POST',
          body: { fields, reason: reason.trim() },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = CaseHumanInputResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The customer request was rejected.');
        return;
      }
      onSubmitted(
        `Customer request recorded for ${outcome.data.fields.join(', ')}. The waiting workflow revalidates the exact identity and eligibility; no action or message is sent without the normal approval.`,
      );
    } catch {
      setError('The customer request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="customer-intake-heading"
      data-testid="customer-intake"
    >
      <div className="nexus-panel__header">
        <h3 id="customer-intake-heading">Customer request intake</h3>
        <StatusBadge tone="info">Exact fields only</StatusBadge>
      </div>
      <Feedback variant="notice" title="The workflow is waiting for human input">
        {prompt}
      </Feedback>
      <p className="nexus-hint">
        These fields become human_input evidence. The workflow never treats the free-form message as
        authority for identity, stock, money or an approved action; a clarification can be corrected
        here and is re-read on resume.
      </p>
      {template ? (
        <p className="nexus-hint" data-testid="customer-template-note">
          Prefilled from the <strong>{template.title}</strong> demo variant. Review every value
          before submitting.
        </p>
      ) : null}
      <div className="nexus-form-grid">
        <label className="nexus-field" htmlFor="customer-intent">
          <span className="nexus-field__label">Intent</span>
          <select
            className="nexus-field__input"
            data-testid="customer-intent"
            id="customer-intent"
            value={values.intent}
            onChange={(event) => update('intent', event.target.value as CustomerIntent)}
          >
            {CUSTOMER_INTENTS.map((intent) => (
              <option key={intent} value={intent}>
                {INTENT_LABELS[intent]}
              </option>
            ))}
          </select>
        </label>
        <TextField
          id="customer-reference"
          label="Customer reference"
          value={values.customerReference}
          onChange={(value) => update('customerReference', value)}
          hint="Exact reference. Names are never matched by similarity."
          maxLength={64}
          testId="customer-reference"
        />
        <TextField
          id="customer-order"
          label="Order reference"
          value={values.orderReference}
          onChange={(value) => update('orderReference', value)}
          hint="Required when the customer has more than one open order."
          maxLength={64}
          testId="customer-order"
        />
        {values.intent === 'return' || values.intent === 'damaged_item' ? (
          <TextField
            id="customer-quantity"
            label="Requested quantity"
            value={values.requestedQuantity}
            onChange={(value) => update('requestedQuantity', value)}
            hint="Whole units. Eligibility is recomputed from the delivered record."
            maxLength={7}
            testId="customer-quantity"
          />
        ) : null}
      </div>
      <TextAreaField
        id="customer-message"
        label="Customer message"
        value={values.message}
        onChange={(value) => update('message', value)}
        hint="The synthetic inbound text. Material facts still come from enterprise records."
        maxLength={5000}
        required
        testId="customer-message"
      />
      {values.intent === 'address_change' ? (
        <div className="nexus-form-grid" data-testid="customer-address-fields">
          <TextField
            id="customer-address-line1"
            label="Address line 1"
            value={values.line1}
            onChange={(value) => update('line1', value)}
            maxLength={200}
            testId="customer-address-line1"
          />
          <TextField
            id="customer-address-line2"
            label="Address line 2"
            value={values.line2}
            onChange={(value) => update('line2', value)}
            maxLength={200}
            testId="customer-address-line2"
          />
          <TextField
            id="customer-address-city"
            label="City"
            value={values.city}
            onChange={(value) => update('city', value)}
            maxLength={100}
            testId="customer-address-city"
          />
          <TextField
            id="customer-address-postal"
            label="Postal code"
            value={values.postalCode}
            onChange={(value) => update('postalCode', value)}
            maxLength={20}
            testId="customer-address-postal"
          />
          <TextField
            id="customer-address-country"
            label="Country code"
            value={values.countryCode}
            onChange={(value) => update('countryCode', value)}
            hint="Two uppercase letters."
            maxLength={2}
            testId="customer-address-country"
          />
        </div>
      ) : null}
      <TextAreaField
        id="customer-reason"
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Required and audited. Explain where the request values came from."
        maxLength={1000}
        required
        testId="customer-reason"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="customer-intake-submit"
          disabled={pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Recording…' : 'Record customer request'}
        </button>
        <span className="nexus-hint">
          Approval stays on the typed whole-plan proposal; generated response text is never approved
          here.
        </span>
      </div>
      {error ? (
        <p className="nexus-error-text" data-testid="customer-intake-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/**
 * C launcher variants. Each one creates an ordinary customer case through the
 * shared intake endpoint; the claim itself is still operator-authored in the
 * case workbench.
 */
export function CustomerRequestLauncher({ canLaunch }: { readonly canLaunch: boolean }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const keysRef = useRef(
    new Map<string, string>(
      CUSTOMER_CLAIM_TEMPLATES.map((template) => [template.id, idempotencyKey()]),
    ),
  );

  function templateIntake(
    template: CustomerClaimTemplate,
  ): { readonly title: string; readonly summary: string; readonly source: { readonly type: 'text'; readonly identity: string; readonly content: string } } {
    const key = keysRef.current.get(template.id) ?? idempotencyKey();
    keysRef.current.set(template.id, key);
    return {
      title: `Customer request: ${template.title}`,
      summary: template.description,
      source: {
        type: 'text',
        identity: `customer-request:${template.id}:${key}`,
        content: template.message,
      },
    };
  }

  async function create(
    template: CustomerClaimTemplate,
    admissionId: string,
  ): Promise<void> {
    if (pendingId !== null) {
      return;
    }
    setPendingId(template.id);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const intake = templateIntake(template);
      const key = keysRef.current.get(template.id);
      if (key === undefined) {
        setError('The customer intake identity could not be prepared.');
        return;
      }
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
          'idempotency-key': key,
        },
        body: JSON.stringify({
          title: intake.title,
          summary: intake.summary,
          source: intake.source,
          scenario: 'customer',
          admissionId,
        }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The customer case could not be created.');
        return;
      }
      const parsed = CaseIntakeResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The customer intake response was not valid.');
        return;
      }
      setNotice(
        `Customer case ${parsed.data.case.id} created. Enter the exact request fields in the workbench.`,
      );
      router.push(`/cases/${parsed.data.case.id}?customerTemplate=${template.id}`);
    } catch {
      setError('The customer intake request could not reach the server.');
    } finally {
      setPendingId(null);
    }
  }

  return (
    <section
      className="nexus-stack"
      aria-labelledby="customer-launch-heading"
      data-testid="customer-launch-panel"
      id="customer-launch-panel"
      {...tourAnchorProps('demo.customer.template')}
    >
      <div className="nexus-panel__header">
        <div>
          <p className="nexus-eyebrow">Scenario C</p>
          <h2 id="customer-launch-heading">Customer request variants</h2>
        </div>
        <StatusBadge tone="info">Replay</StatusBadge>
      </div>
      <p className="nexus-hint">
        A variant creates an ordinary customer case only. The exact claim is operator intake data in
        the workbench; no identity, amount or action is derived from the variant text.
      </p>
      {!canLaunch ? (
        <StatusBadge tone="neutral">Customer intake requires the operator role</StatusBadge>
      ) : null}
      {notice !== null ? (
        <Feedback variant="notice" title="Customer request created" testId="customer-launch-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Customer request was not created" testId="customer-launch-error">
          {error}
        </Feedback>
      ) : null}
      <div className="nexus-card-grid">
        {CUSTOMER_CLAIM_TEMPLATES.map((template) => (
          <article className="nexus-card" key={template.id} data-testid={`customer-variant-${template.id}`} {...tourAnchorProps('demo.customer.template', template.id)}>
            <div className="nexus-card__header">
              <h3>{template.title}</h3>
            </div>
            <p>{template.description}</p>
            <dl className="nexus-detail-list">
              <div>
                <dt>Customer reference</dt>
                <dd>
                  <code>{template.customerReference}</code>
                </dd>
              </div>
              <div>
                <dt>Order reference</dt>
                <dd>{template.orderReference === '' ? 'Ask for the exact order' : template.orderReference}</dd>
              </div>
              <div>
                <dt>Intent</dt>
                <dd>{INTENT_LABELS[template.intent]}</dd>
              </div>
            </dl>
            <ExecutionAdmissionControls
              disabled={!canLaunch || pendingId !== null}
              inputParts={caseIntakeAdmissionParts({
                ...templateIntake(template),
                scenario: 'customer',
              })}
              launchTestId={`customer-launch-${template.id}`}
              onLaunch={(input: ExecutionLaunchInput) =>
                create(template, input.admissionId)
              }
              operationKind="customer"
              pending={pendingId === template.id}
              requiredCapabilities={[
                'Exact customer and order identity',
                'Deterministic enterprise context reads',
                'Typed response draft with independent review',
              ]}
            />
          </article>
        ))}
      </div>
      <CustomerCustomIntake canLaunch={canLaunch} />
    </section>
  );
}

/**
 * F84 non-template customer intake. The operator supplies the actual message
 * content and the case records it as accessible source content; exact
 * identity, intent and quantity are still entered and revalidated in the
 * ordinary workbench intake.
 */
function CustomerCustomIntake({ canLaunch }: { readonly canLaunch: boolean }) {
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [launchKey, setLaunchKey] = useState(() => idempotencyKey());

  // The idempotency key is part of the recorded source identity and therefore
  // part of the previewed admission. Changing the input must use a fresh key
  // so the previous request cannot be replayed with different content.
  useEffect(() => {
    setLaunchKey(idempotencyKey());
  }, [title, message]);

  const intakeParts = caseIntakeAdmissionParts({
    title: title.trim(),
    summary: message.trim().slice(0, 5000),
    source: {
      type: 'text',
      identity: `customer-request:custom:${launchKey}`,
      content: message.trim(),
    },
    scenario: 'customer',
  });

  async function create(admissionId: string): Promise<void> {
    if (pending) {
      return;
    }
    if (title.trim() === '' || message.trim() === '') {
      setError('A title and the actual customer message are required.');
      return;
    }
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
          'idempotency-key': launchKey,
        },
        body: JSON.stringify({
          title: title.trim(),
          summary: message.trim().slice(0, 5000),
          source: {
            type: 'text',
            identity: `customer-request:custom:${launchKey}`,
            content: message.trim(),
          },
          scenario: 'customer',
          admissionId,
        }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The customer case could not be created.');
        return;
      }
      const parsed = CaseIntakeResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The customer intake response was not valid.');
        return;
      }
      setNotice(
        `Customer case ${parsed.data.case.id} created from the recorded source message.`,
      );
      router.push(`/cases/${parsed.data.case.id}?customerTemplate=custom`);
    } catch {
      setError('The customer intake request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="customer-custom-heading"
      data-testid="customer-custom-intake"
    >
      <div className="nexus-panel__header">
        <h3 id="customer-custom-heading">Your own customer request</h3>
        <StatusBadge tone="info">Actual source content</StatusBadge>
      </div>
      <p className="nexus-hint">
        Create a normal customer case from a message that is not in the demo catalog. The source
        message is recorded with the case; the exact customer identity, intent and quantity are
        still operator fields in the workbench and are never inferred from this text.
      </p>
      {!canLaunch ? (
        <StatusBadge tone="neutral">Custom customer intake requires the operator role</StatusBadge>
      ) : null}
      <TextField
        id="customer-custom-title"
        label="Case title"
        value={title}
        onChange={setTitle}
        maxLength={200}
        required
        testId="customer-custom-title"
      />
      <TextAreaField
        id="customer-custom-message"
        label="Actual customer message"
        value={message}
        onChange={setMessage}
        hint="This is recorded as the accessible intake source, not only as a message id."
        maxLength={5000}
        required
        testId="customer-custom-message"
      />
      <ExecutionAdmissionControls
        disabled={!canLaunch || pending}
        inputParts={intakeParts}
        launchTestId="customer-custom-launch"
        onLaunch={(input: ExecutionLaunchInput) => create(input.admissionId)}
        operationKind="customer"
        pending={pending}
        requiredCapabilities={[
          'Exact customer and order identity',
          'Deterministic enterprise context reads',
          'Typed response draft with independent review',
        ]}
      />
      {notice !== null ? (
        <Feedback variant="notice" title="Customer case created" testId="customer-custom-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Customer case was not created" testId="customer-custom-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
