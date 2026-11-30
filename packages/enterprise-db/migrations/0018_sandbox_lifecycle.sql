-- F56 enterprise sandbox lifecycle: inactive target and frozen old generation.
ALTER TABLE enterprise.sandboxes DROP CONSTRAINT IF EXISTS sandboxes_status_check;
ALTER TABLE enterprise.sandboxes
  ADD CONSTRAINT sandboxes_status_check
  CHECK (status IN ('active', 'inactive', 'frozen', 'retired'));

-- A fresh seed generation reuses the authored fixture ids, so the seeded
-- business tables are keyed by generation first. Runtime tables keep their
-- unique random ids because each generation starts without past effects.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'suppliers',
    'products',
    'customers',
    'agreements',
    'purchase_orders',
    'purchase_order_lines',
    'sales_orders',
    'sales_order_lines',
    'inventory',
    'inventory_reservations',
    'deliveries',
    'delivery_lines',
    'invoices',
    'invoice_lines',
    'invoice_document_keys',
    'customer_terms',
    'customer_communications'
  ] LOOP
    EXECUTE format(
      'ALTER TABLE enterprise.%I DROP CONSTRAINT IF EXISTS %I',
      target,
      target || '_pkey'
    );
    EXECUTE format(
      'ALTER TABLE enterprise.%I ADD CONSTRAINT %I PRIMARY KEY (sandbox_id, id)',
      target,
      target || '_pkey'
    );
  END LOOP;
END
$$;

-- The private simulator owns the lifecycle endpoints guarded by the
-- worker-only lifecycle token. Seeding a fresh generation needs insert access
-- to the fixed fixture tables; commands keep their narrower grants.
GRANT INSERT ON
  enterprise.sandboxes,
  enterprise.suppliers,
  enterprise.products,
  enterprise.customers,
  enterprise.agreements,
  enterprise.purchase_orders,
  enterprise.purchase_order_lines,
  enterprise.sales_orders,
  enterprise.sales_order_lines,
  enterprise.inventory,
  enterprise.inventory_reservations,
  enterprise.deliveries,
  enterprise.delivery_lines,
  enterprise.invoices,
  enterprise.invoice_lines,
  enterprise.invoice_document_keys,
  enterprise.customer_terms,
  enterprise.customer_communications
TO enterprise_app;

GRANT UPDATE (name, status, business_effective_at, version, updated_at, retired_at)
  ON enterprise.sandboxes TO enterprise_app;
