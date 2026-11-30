import { describe, expect, it } from 'vitest';
import { UiDescriptorSchema } from '@nexus/contracts';
import {
  APPROVAL_CENTER_HREF,
  descriptorActionHref,
} from '../../packages/ui/src/descriptors/actions.js';

const CASE_ID = 'f4700000-0000-4000-8000-000000000001';
const EVIDENCE_ID = 'f47e0000-0000-4000-8000-000000000001';
const REVISION_ID = 'f47b0000-0000-4000-8000-000000000002';
const HASH = 'a'.repeat(64);

function clarification(overrides: Record<string, unknown> = {}): unknown {
  return {
    kind: 'clarification_form',
    title: 'Missing information',
    fields: [
      {
        control: 'text',
        key: 'supplier_name',
        label: 'Supplier name',
        required: false,
        maxLength: 500,
      },
    ],
    submitAction: { action: 'request_clarification', targetId: CASE_ID },
    ...overrides,
  };
}

function approvalSummary(): unknown {
  return {
    kind: 'approval_summary',
    title: 'Current proposal',
    proposalId: CASE_ID,
    actionRevisionId: REVISION_ID,
    planHash: HASH,
    requiredRoles: ['operator'],
    aggregateImpact: null,
    items: [{ itemId: CASE_ID, label: 'Add internal note', amountMinor: null }],
    actions: [
      { action: 'approve', targetId: REVISION_ID },
      { action: 'reject', targetId: REVISION_ID },
    ],
  };
}

describe('F47 closed descriptor catalog', () => {
  it('accepts only the five closed descriptor kinds', () => {
    expect(UiDescriptorSchema.safeParse(clarification()).success).toBe(true);
    expect(UiDescriptorSchema.safeParse(approvalSummary()).success).toBe(true);
    expect(UiDescriptorSchema.safeParse({ kind: 'html_panel', html: '<b>x</b>' }).success).toBe(
      false,
    );
    expect(
      UiDescriptorSchema.safeParse({
        kind: 'script_panel',
        src: 'https://example.invalid/panel.js',
      }).success,
    ).toBe(false);
  });

  it('rejects HTML labels, undeclared fields and control characters', () => {
    expect(
      UiDescriptorSchema.safeParse(
        clarification({
          title: '<img src=x onerror="window.__xss=1">',
        }),
      ).success,
    ).toBe(false);
    expect(
      UiDescriptorSchema.safeParse(
        clarification({
          fields: [
            {
              control: 'text',
              key: 'supplier_name',
              label: 'Supplier name',
              required: false,
              maxLength: 500,
              html: '<script>alert(1)</script>',
            },
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      UiDescriptorSchema.safeParse(
        clarification({
          fields: [
            {
              control: 'text',
              key: 'not a registered key',
              label: 'Supplier name',
              required: false,
              maxLength: 500,
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it('rejects forged action targets and undeclared action kinds', () => {
    const forged = clarification({
      submitAction: { action: 'open_case', targetId: 'javascript:alert(1)' },
    });
    expect(UiDescriptorSchema.safeParse(forged).success).toBe(false);
    const unknownAction = clarification({
      submitAction: { action: 'navigate', targetId: CASE_ID, href: 'https://evil.invalid' },
    });
    expect(UiDescriptorSchema.safeParse(unknownAction).success).toBe(false);
    const approvalWithUrl = { ...(approvalSummary() as object), url: 'https://evil.invalid' };
    expect(UiDescriptorSchema.safeParse(approvalWithUrl).success).toBe(false);
  });

  it('maps approved actions to fixed same-origin routes only', () => {
    expect(
      descriptorActionHref(
        { action: 'open_case', targetId: CASE_ID },
        { caseId: CASE_ID },
      ),
    ).toBe(`/cases/${CASE_ID}`);
    expect(
      descriptorActionHref(
        { action: 'open_evidence', targetId: EVIDENCE_ID },
        { caseId: CASE_ID },
      ),
    ).toBe(`/cases/${CASE_ID}?evidence=${EVIDENCE_ID}`);
    expect(
      descriptorActionHref(
        { action: 'open_evidence', targetId: EVIDENCE_ID },
        { caseId: null },
      ),
    ).toBeNull();
    expect(
      descriptorActionHref(
        { action: 'approve', targetId: REVISION_ID },
        { caseId: CASE_ID },
      ),
    ).toBe(APPROVAL_CENTER_HREF);
    expect(
      descriptorActionHref(
        { action: 'reject', targetId: REVISION_ID },
        { caseId: CASE_ID },
      ),
    ).toBe(APPROVAL_CENTER_HREF);
    expect(
      descriptorActionHref(
        { action: 'request_clarification', targetId: CASE_ID },
        { caseId: CASE_ID },
      ),
    ).toBeNull();
    expect(
      descriptorActionHref(
        { action: 'cancel_run', targetId: CASE_ID },
        { caseId: CASE_ID },
      ),
    ).toBeNull();
  });
});
