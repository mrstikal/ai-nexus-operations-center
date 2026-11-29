-- F32: invoice reconciled/hold dispositions.
--
-- Adds the persisted hold reason, widens the receipt constraints for the two
-- invoice-status command kinds and grants only the invoice columns the
-- command updates. Invoice money and identity rows are not deleted or paid.

ALTER TABLE enterprise.invoices
  ADD COLUMN hold_reason text NULL;

ALTER TABLE enterprise.invoices
  ADD CONSTRAINT invoices_hold_reason_check CHECK (
    hold_reason IS NULL OR hold_reason IN (
      'duplicate',
      'price_mismatch',
      'missing_receipt',
      'quantity_mismatch',
      'tax_mismatch',
      'other'
    )
  ),
  ADD CONSTRAINT invoices_hold_reason_status_check CHECK (
    (status = 'on_hold') = (hold_reason IS NOT NULL)
  );

ALTER TABLE enterprise.command_receipts
  DROP CONSTRAINT command_receipts_kind_check,
  DROP CONSTRAINT command_receipts_result_type_check,
  DROP CONSTRAINT command_receipts_kind_result_check;

ALTER TABLE enterprise.command_receipts
  ADD CONSTRAINT command_receipts_kind_check CHECK (
    command_kind IN (
      'enterprise.create_purchase_order',
      'enterprise.send_message',
      'enterprise.post_goods_receipt',
      'enterprise.mark_invoice_reconciled',
      'enterprise.hold_invoice'
    )
  ),
  ADD CONSTRAINT command_receipts_result_type_check CHECK (
    result_entity_type IN ('purchase_order', 'communication', 'delivery', 'invoice')
  ),
  ADD CONSTRAINT command_receipts_kind_result_check CHECK (
    (command_kind = 'enterprise.create_purchase_order' AND result_entity_type = 'purchase_order')
    OR (command_kind = 'enterprise.send_message' AND result_entity_type = 'communication')
    OR (command_kind = 'enterprise.post_goods_receipt' AND result_entity_type = 'delivery')
    OR (
      command_kind IN ('enterprise.mark_invoice_reconciled', 'enterprise.hold_invoice')
      AND result_entity_type = 'invoice'
    )
  );

ALTER TABLE enterprise.command_receipt_entity_changes
  DROP CONSTRAINT command_receipt_changes_entity_type_check;

ALTER TABLE enterprise.command_receipt_entity_changes
  ADD CONSTRAINT command_receipt_changes_entity_type_check CHECK (
    entity_type IN (
      'purchase_order',
      'purchase_order_line',
      'inventory',
      'communication',
      'delivery',
      'delivery_line',
      'invoice'
    )
  );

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
      'invoice'
    )
  );

GRANT UPDATE (status, hold_reason, version, updated_at)
  ON enterprise.invoices TO enterprise_app;
