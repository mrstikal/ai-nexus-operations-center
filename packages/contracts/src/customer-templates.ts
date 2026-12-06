import { z } from 'zod';

/**
 * Closed identifiers for the customer intake templates shipped with the demo.
 * The template data stays in the web application; shared contracts only own the
 * vocabulary so manifest/tour content and query parameters cannot invent an id.
 */
export const CUSTOMER_TEMPLATE_IDS = [
  'delivery-status',
  'late-delivery',
  'return',
  'damaged-item',
  'billing-discrepancy',
  'address-change',
  'unsupported',
  'unknown-customer',
] as const;

export const CustomerTemplateIdSchema = z.enum(CUSTOMER_TEMPLATE_IDS);
export type CustomerTemplateId = z.infer<typeof CustomerTemplateIdSchema>;
