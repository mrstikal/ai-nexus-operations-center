import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildCustomerResolution,
  customerImpactDetails,
  type CustomerResolutionInput,
} from '@nexus/domain/customer/resolution-options';
import { delayPenaltyMinor, lateCalendarDays } from '@nexus/domain/customer/impact';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function facts(overrides: Partial<CustomerResolutionInput> = {}): CustomerResolutionInput {
  return {
    intent: 'return',
    orderStatus: 'delivered',
    customerStatus: 'active',
    deliveredAt: '2026-10-30T09:00:00Z',
    shippedAt: '2026-10-29T09:00:00Z',
    promisedDeliveryAt: '2026-10-28T17:00:00Z',
    businessEffectiveAt: '2026-11-02T09:00:00Z',
    returnWindowDays: 30,
    replacementWindowDays: 30,
    addressChangeAllowedBeforeDispatch: true,
    hasActiveReservation: false,
    hasDeliveryAddress: false,
    requestedQuantity: null,
    availableQuantity: 10,
    confirmedDamagedQuantity: 4,
    priorReplacementQuantity: 0,
    availableStock: 15,
    hasAddress: false,
    hasBillingReport: false,
    billingDiscrepancyMinor: null,
    dailyPenaltyMinor: '1000',
    penaltyCapMinor: '2500',
    ...overrides,
  };
}

describe('F41 customer rules', () => {
  it('composes the return and replacement predicates with exact quantities', () => {
    const requestedReturn = buildCustomerResolution(
      facts({ requestedQuantity: 5, availableQuantity: 10 }),
    );
    expect(requestedReturn.status).toBe('ready');
    expect(requestedReturn.options[0]).toMatchObject({
      kind: 'return_authorization',
      eligible: true,
      allowedActionKind: 'enterprise.create_return_authorization',
      quantity: 5,
    });

    const partialReturn = buildCustomerResolution(facts({ requestedQuantity: 12 }));
    expect(partialReturn.options[0]?.quantity).toBe(10);

    const noReturn = buildCustomerResolution(facts({ availableQuantity: 0 }));
    expect(noReturn.status).toBe('escalate');
    expect(noReturn.options[0]?.reason).toContain('No delivered quantity');

    const damage = buildCustomerResolution(
      facts({ intent: 'damaged_item', confirmedDamagedQuantity: 4, priorReplacementQuantity: 2, requestedQuantity: 5 }),
    );
    expect(damage.status).toBe('ready');
    expect(damage.options[0]).toMatchObject({
      kind: 'replacement_shipment',
      quantity: 2,
    });

    const noDamage = buildCustomerResolution(
      facts({ intent: 'damaged_item', confirmedDamagedQuantity: 0 }),
    );
    expect(noDamage.status).toBe('escalate');

    const shortage = buildCustomerResolution(
      facts({
        intent: 'damaged_item',
        confirmedDamagedQuantity: 4,
        availableStock: 1,
        requestedQuantity: 2,
      }),
    );
    expect(shortage.status).toBe('escalate');
    expect(shortage.dependency).toEqual({
      caseType: 'A',
      reason: 'insufficient_stock',
    });
  });

  it('rejects returns and replacements outside the configured time windows', () => {
    const lateReturn = buildCustomerResolution(
      facts({ businessEffectiveAt: '2026-12-05T09:00:00Z' }),
    );
    expect(lateReturn.status).toBe('escalate');
    expect(lateReturn.options[0]?.reason).toContain('outside the return window');

    const lateReplacement = buildCustomerResolution(
      facts({
        intent: 'damaged_item',
        businessEffectiveAt: '2026-12-05T09:00:00Z',
        confirmedDamagedQuantity: 4,
      }),
    );
    expect(lateReplacement.status).toBe('escalate');
    expect(lateReplacement.options[0]?.reason).toContain(
      'outside the replacement window',
    );

    const shorterWindow = buildCustomerResolution(
      facts({ returnWindowDays: 2, businessEffectiveAt: '2026-11-02T09:00:00Z' }),
    );
    expect(shorterWindow.status).toBe('escalate');
  });

  it('uses line-level prior quantities for return and replacement eligibility', () => {
    const lines = [
      {
        lineId: '11111111-1111-4111-8111-111111111111',
        deliveredQuantity: 5,
        priorReturnedQuantity: 4,
        confirmedDamagedQuantity: 0,
        priorReplacementQuantity: 0,
      },
    ];
    const lineReturn = buildCustomerResolution(
      facts({
        requestedQuantity: 5,
        availableQuantity: 5,
        lines,
      }),
    );
    expect(lineReturn.status).toBe('ready');
    expect(lineReturn.options[0]).toMatchObject({
      kind: 'return_authorization',
      quantity: 1,
    });

    const damagedLines = [
      {
        lineId: '11111111-1111-4111-8111-111111111111',
        deliveredQuantity: 5,
        priorReturnedQuantity: 0,
        confirmedDamagedQuantity: 4,
        priorReplacementQuantity: 4,
      },
    ];
    const noRemainingDamage = buildCustomerResolution(
      facts({
        intent: 'damaged_item',
        requestedQuantity: 1,
        confirmedDamagedQuantity: 4,
        lines: damagedLines,
      }),
    );
    expect(noRemainingDamage.status).toBe('escalate');
    expect(noRemainingDamage.options[0]?.reason).toContain(
      'No confirmed damage remains',
    );
  });

  it('requires linked B evidence for billing and a complete address for an address change', () => {
    const missingBilling = buildCustomerResolution(
      facts({ intent: 'billing_discrepancy' }),
    );
    expect(missingBilling.status).toBe('dependency_required');
    expect(missingBilling.dependency?.caseType).toBe('B');

    const billing = buildCustomerResolution(
      facts({
        intent: 'billing_discrepancy',
        hasBillingReport: true,
        billingDiscrepancyMinor: '500',
      }),
    );
    expect(billing.status).toBe('ready');
    expect(billing.options[0]).toMatchObject({
      kind: 'credit_note_draft',
      amountMinor: '500',
      allowedActionKind: 'enterprise.create_credit_note_draft',
    });

    const missingAddress = buildCustomerResolution(
      facts({
        intent: 'address_change',
        orderStatus: 'confirmed',
        shippedAt: null,
        hasAddress: false,
      }),
    );
    expect(missingAddress.status).toBe('needs_input');
    expect(missingAddress.missingFields).toEqual(['address']);

    const address = buildCustomerResolution(
      facts({
        intent: 'address_change',
        orderStatus: 'confirmed',
        shippedAt: null,
        hasAddress: true,
      }),
    );
    expect(address.status).toBe('ready');
    expect(address.options[0]?.allowedActionKind).toBe(
      'enterprise.change_delivery_address',
    );

    const allocated = buildCustomerResolution(
      facts({
        intent: 'address_change',
        orderStatus: 'confirmed',
        shippedAt: null,
        hasActiveReservation: true,
        hasAddress: true,
      }),
    );
    expect(allocated.status).toBe('escalate');
  });

  it('computes exact late calendar days and capped penalties without model values', () => {
    expect(lateCalendarDays('2026-10-30T17:00:00Z', '2026-11-02T09:00:00Z')).toBe(2);
    expect(lateCalendarDays('2026-11-05T17:00:00Z', '2026-11-02T09:00:00Z')).toBe(0);
    expect(delayPenaltyMinor(2, '1000', '2500')).toBe('2000');
    expect(delayPenaltyMinor(3, '1000', '2500')).toBe('2500');
    expect(delayPenaltyMinor(2, null, '2500')).toBeNull();

    const status = buildCustomerResolution(
      facts({ intent: 'late_delivery', businessEffectiveAt: '2026-11-02T09:00:00Z' }),
    );
    expect(status.status).toBe('ready');
    expect(status.options[0]?.kind).toBe('status_response');
    const impacts = customerImpactDetails(
      facts({ intent: 'late_delivery' }),
      status,
    );
    expect(impacts.lateCalendarDays).toBe(4);
    expect(impacts.delayPenaltyMinor).toBe('2500');

    const unsupported = buildCustomerResolution(facts({ intent: 'unsupported' }));
    expect(unsupported.status).toBe('escalate');
  });

  it('keeps the checked-in C fixtures valid and explicit', () => {
    for (const id of [
      'c-delay',
      'c-damage',
      'c-return',
      'c-billing',
      'c-address',
      'c-unknown-customer',
      'c-insufficient-stock',
    ]) {
      const fixture = JSON.parse(
        readFileSync(path.join(root, 'fixtures/scenarios', `${id}.json`), 'utf8'),
      ) as { id: string; claim: { intent: string }; expected: { status: string } };
      expect(fixture.id).toBe(id);
      expect(fixture.claim.intent.length).toBeGreaterThan(0);
      expect(fixture.expected.status.length).toBeGreaterThan(0);
    }
  });
});
