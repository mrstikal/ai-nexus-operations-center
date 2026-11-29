-- F39: verified credit-note draft command.
--
-- Creates one draft document linked to an existing invoice and its purchase
-- order. It never issues a credit, refunds, pays or mutates a ledger, invoice
-- status, stock or money; it only records the bounded draft and its audit link.

CREATE TABLE enterprise.credit_note_drafts (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  invoice_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  status text NOT NULL CHECK (status = 'draft'),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 1 AND amount_minor <= 1000000000000),
  eligible_discrepancy_minor bigint NOT NULL CHECK (
    eligible_discrepancy_minor >= 0 AND eligible_discrepancy_minor <= 1000000000000
  ),
  reason text NOT NULL CHECK (reason IN ('return', 'damage', 'overcharge', 'other')),
  report_id uuid NOT NULL,
  report_hash text NOT NULL CHECK (report_hash ~ '^[a-f0-9]{64}$'),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  FOREIGN KEY (sandbox_id, invoice_id)
    REFERENCES enterprise.invoices (sandbox_id, id),
  FOREIGN KEY (sandbox_id, supplier_id)
    REFERENCES enterprise.suppliers (sandbox_id, id),
  FOREIGN KEY (sandbox_id, purchase_order_id)
    REFERENCES enterprise.purchase_orders (sandbox_id, id)
);

CREATE INDEX credit_note_drafts_sandbox_invoice_idx
  ON enterprise.credit_note_drafts (sandbox_id, invoice_id, created_at, id);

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
      'enterprise.create_credit_note_draft'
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
      'credit_note_draft'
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
      'credit_note_draft'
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
      'credit_note_draft'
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
      'credit_note_draft'
    )
  );

REVOKE ALL ON enterprise.credit_note_drafts FROM PUBLIC;

GRANT SELECT, INSERT ON enterprise.credit_note_drafts TO enterprise_app;
