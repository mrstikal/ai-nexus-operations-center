-- F44: the shared simulator models a customer delivery as the delivered sales
-- order, and scenario-C return/replacement plans bind that exact delivery
-- version alongside the sales order. Widen the command receipt base-version
-- entity types so an approved plan can record the delivery base version.

ALTER TABLE enterprise.command_receipt_base_versions
  DROP CONSTRAINT command_receipt_base_versions_entity_type_check;

ALTER TABLE enterprise.command_receipt_base_versions
  ADD CONSTRAINT command_receipt_base_versions_entity_type_check CHECK (
    entity_type IN (
      'sandbox',
      'supplier',
      'product',
      'customer',
      'agreement',
      'purchase_order',
      'inventory',
      'invoice',
      'sales_order',
      'delivery',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address'
    )
  );
