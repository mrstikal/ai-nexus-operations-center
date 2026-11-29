-- F38: damaged-item replacement shipment and stock reservation.
--
-- Creates the bounded replacement shipment/line tables, links replacement
-- reservations to their shipment, widens the receipt/outbox checks for the new
-- command kind/entities and grants only the DML the command needs. A replacement
-- is allocated, never delivered immediately, and never changes money.

CREATE TABLE enterprise.replacement_shipments (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  customer_id uuid NOT NULL,
  sales_order_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  verified_address_ref uuid NOT NULL,
  status text NOT NULL CHECK (status = 'allocated'),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  FOREIGN KEY (sandbox_id, customer_id)
    REFERENCES enterprise.customers (sandbox_id, id),
  FOREIGN KEY (sandbox_id, sales_order_id)
    REFERENCES enterprise.sales_orders (sandbox_id, id)
);

CREATE INDEX replacement_shipments_sandbox_order_idx
  ON enterprise.replacement_shipments (sandbox_id, sales_order_id, created_at, id);

CREATE TABLE enterprise.replacement_shipment_lines (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  replacement_shipment_id uuid NOT NULL,
  sales_order_line_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 1 AND quantity <= 1000000),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, replacement_shipment_id, sales_order_line_id),
  FOREIGN KEY (sandbox_id, replacement_shipment_id)
    REFERENCES enterprise.replacement_shipments (sandbox_id, id),
  FOREIGN KEY (sandbox_id, sales_order_line_id)
    REFERENCES enterprise.sales_order_lines (sandbox_id, id),
  FOREIGN KEY (sandbox_id, product_id)
    REFERENCES enterprise.products (sandbox_id, id)
);

CREATE INDEX replacement_shipment_lines_sandbox_order_line_idx
  ON enterprise.replacement_shipment_lines (sandbox_id, sales_order_line_id);

ALTER TABLE enterprise.inventory_reservations
  ADD COLUMN replacement_shipment_id uuid NULL;

ALTER TABLE enterprise.inventory_reservations
  ADD CONSTRAINT inventory_reservations_replacement_fk
  FOREIGN KEY (sandbox_id, replacement_shipment_id)
    REFERENCES enterprise.replacement_shipments (sandbox_id, id);

CREATE INDEX inventory_reservations_sandbox_replacement_idx
  ON enterprise.inventory_reservations (sandbox_id, replacement_shipment_id);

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
      'enterprise.create_replacement_shipment'
    )
  ),
  ADD CONSTRAINT command_receipts_result_type_check CHECK (
    result_entity_type IN (
      'purchase_order',
      'communication',
      'delivery',
      'invoice',
      'return_authorization',
      'replacement_shipment'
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
      'replacement_shipment'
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
      'replacement_shipment'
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
      'replacement_shipment'
    )
  );

REVOKE ALL ON enterprise.replacement_shipments FROM PUBLIC;
REVOKE ALL ON enterprise.replacement_shipment_lines FROM PUBLIC;

GRANT SELECT, INSERT ON enterprise.replacement_shipments TO enterprise_app;
GRANT SELECT, INSERT ON enterprise.replacement_shipment_lines TO enterprise_app;
GRANT INSERT ON enterprise.inventory_reservations TO enterprise_app;
