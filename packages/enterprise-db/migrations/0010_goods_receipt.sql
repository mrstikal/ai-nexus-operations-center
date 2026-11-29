-- F31: goods-receipt command support.
--
-- The delivery identity constraints from 0009_finance.sql already make a
-- (sandbox, supplier, normalized reference) delivery unique; this migration
-- widens the receipt/command constraints for the new command kind, allows the
-- delivery entity changes it records and grants only the DML the command needs.

ALTER TABLE enterprise.command_receipts
  DROP CONSTRAINT command_receipts_command_kind_check,
  DROP CONSTRAINT command_receipts_result_entity_type_check,
  DROP CONSTRAINT command_receipts_check1;

ALTER TABLE enterprise.command_receipts
  ADD CONSTRAINT command_receipts_kind_check CHECK (
    command_kind IN (
      'enterprise.create_purchase_order',
      'enterprise.send_message',
      'enterprise.post_goods_receipt'
    )
  ),
  ADD CONSTRAINT command_receipts_result_type_check CHECK (
    result_entity_type IN ('purchase_order', 'communication', 'delivery')
  ),
  ADD CONSTRAINT command_receipts_kind_result_check CHECK (
    (command_kind = 'enterprise.create_purchase_order' AND result_entity_type = 'purchase_order')
    OR (command_kind = 'enterprise.send_message' AND result_entity_type = 'communication')
    OR (command_kind = 'enterprise.post_goods_receipt' AND result_entity_type = 'delivery')
  );

ALTER TABLE enterprise.command_receipt_entity_changes
  DROP CONSTRAINT command_receipt_entity_changes_entity_type_check;

ALTER TABLE enterprise.command_receipt_entity_changes
  ADD CONSTRAINT command_receipt_changes_entity_type_check CHECK (
    entity_type IN (
      'purchase_order',
      'purchase_order_line',
      'inventory',
      'communication',
      'delivery',
      'delivery_line'
    )
  );

GRANT INSERT ON enterprise.deliveries TO enterprise_app;
GRANT INSERT ON enterprise.delivery_lines TO enterprise_app;
GRANT UPDATE (status, version, updated_at) ON enterprise.deliveries TO enterprise_app;
GRANT UPDATE (received_quantity, version, updated_at)
  ON enterprise.purchase_order_lines TO enterprise_app;
