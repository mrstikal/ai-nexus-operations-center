-- F40: pre-dispatch delivery address change.
--
-- Stores exactly one replacement delivery address per sales order before
-- dispatch. No order price, quantity, customer, payment or shipped state is
-- editable; the address row is immutable once created.

CREATE TABLE enterprise.sales_order_delivery_addresses (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  sales_order_id uuid NOT NULL,
  line1 text NOT NULL CHECK (char_length(line1) BETWEEN 1 AND 200),
  line2 text NULL CHECK (line2 IS NULL OR char_length(line2) BETWEEN 1 AND 200),
  city text NOT NULL CHECK (char_length(city) BETWEEN 1 AND 100),
  postal_code text NOT NULL CHECK (
    char_length(postal_code) BETWEEN 2 AND 20
    AND postal_code ~ '^[A-Za-z0-9][A-Za-z0-9 -]*$'
  ),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, sales_order_id),
  FOREIGN KEY (sandbox_id, sales_order_id)
    REFERENCES enterprise.sales_orders (sandbox_id, id)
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
      'enterprise.hold_invoice',
      'enterprise.create_return_authorization',
      'enterprise.create_replacement_shipment',
      'enterprise.create_credit_note_draft',
      'enterprise.change_delivery_address'
    )
  ),
  ADD CONSTRAINT command_receipts_result_type_check CHECK (
    result_entity_type IN (
      'purchase_order',
      'communication',
      'delivery',
      'invoice',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address'
    )
  ),
  ADD CONSTRAINT command_receipts_kind_result_check CHECK (
    (command_kind = 'enterprise.create_purchase_order' AND result_entity_type = 'purchase_order')
    OR (command_kind = 'enterprise.send_message' AND result_entity_type = 'communication')
    OR (command_kind = 'enterprise.post_goods_receipt' AND result_entity_type = 'delivery')
    OR (
      command_kind IN ('enterprise.mark_invoice_reconciled', 'enterprise.hold_invoice')
      AND result_entity_type = 'invoice'
    )
    OR (
      command_kind = 'enterprise.create_return_authorization'
      AND result_entity_type = 'return_authorization'
    )
    OR (
      command_kind = 'enterprise.create_replacement_shipment'
      AND result_entity_type = 'replacement_shipment'
    )
    OR (
      command_kind = 'enterprise.create_credit_note_draft'
      AND result_entity_type = 'credit_note_draft'
    )
    OR (
      command_kind = 'enterprise.change_delivery_address'
      AND result_entity_type = 'delivery_address'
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
      'invoice',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address'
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
      'invoice',
      'sales_order',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address'
    )
  );

ALTER TABLE enterprise.event_outbox
  DROP CONSTRAINT event_outbox_aggregate_type_check;

ALTER TABLE enterprise.event_outbox
  ADD CONSTRAINT event_outbox_aggregate_type_check CHECK (
    aggregate_type IN (
      'inventory',
      'communication',
      'purchase_order',
      'supplier',
      'invoice',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address'
    )
  );

REVOKE ALL ON enterprise.sales_order_delivery_addresses FROM PUBLIC;

GRANT SELECT, INSERT ON enterprise.sales_order_delivery_addresses TO enterprise_app;
