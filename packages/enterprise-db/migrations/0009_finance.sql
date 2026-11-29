CREATE TABLE enterprise.deliveries (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$'),
  normalized_reference text NOT NULL CHECK (normalized_reference ~ '^[A-Z0-9]{1,64}$'),
  supplier_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('staged', 'registered', 'void')),
  delivery_date timestamptz NOT NULL,
  document_key_sha256 text NULL CHECK (
    document_key_sha256 IS NULL OR document_key_sha256 ~ '^[a-f0-9]{64}$'
  ),
  version integer NOT NULL CHECK (version >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, supplier_id, normalized_reference),
  FOREIGN KEY (sandbox_id, supplier_id)
    REFERENCES enterprise.suppliers (sandbox_id, id),
  FOREIGN KEY (sandbox_id, purchase_order_id)
    REFERENCES enterprise.purchase_orders (sandbox_id, id)
);

CREATE UNIQUE INDEX deliveries_sandbox_supplier_document_key
  ON enterprise.deliveries (sandbox_id, supplier_id, document_key_sha256)
  WHERE document_key_sha256 IS NOT NULL;

CREATE INDEX deliveries_sandbox_order_idx
  ON enterprise.deliveries (sandbox_id, purchase_order_id, delivery_date);

CREATE TABLE enterprise.delivery_lines (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  delivery_id uuid NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1 AND line_number <= 999),
  product_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 1 AND quantity <= 1000000),
  version integer NOT NULL CHECK (version >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, delivery_id, line_number),
  FOREIGN KEY (sandbox_id, delivery_id)
    REFERENCES enterprise.deliveries (sandbox_id, id),
  FOREIGN KEY (sandbox_id, product_id)
    REFERENCES enterprise.products (sandbox_id, id)
);

CREATE INDEX delivery_lines_sandbox_product_idx
  ON enterprise.delivery_lines (sandbox_id, product_id, delivery_id);

CREATE TABLE enterprise.invoices (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$'),
  normalized_number text NOT NULL CHECK (normalized_number ~ '^[A-Z0-9]{1,64}$'),
  supplier_id uuid NOT NULL,
  purchase_order_id uuid NULL,
  status text NOT NULL CHECK (status IN ('staged', 'reconciled', 'on_hold', 'void')),
  currency text NOT NULL CHECK (currency = 'EUR'),
  invoice_date timestamptz NOT NULL,
  net_minor bigint NOT NULL CHECK (net_minor >= 0 AND net_minor <= 1000000000000),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0 AND tax_minor <= 1000000000000),
  gross_minor bigint NOT NULL CHECK (
    gross_minor >= 0
    AND gross_minor <= 1000000000000
    AND gross_minor = net_minor + tax_minor
  ),
  version integer NOT NULL CHECK (version >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  -- Supplier + normalized invoice number + currency is the immutable duplicate key.
  UNIQUE (sandbox_id, supplier_id, normalized_number, currency),
  FOREIGN KEY (sandbox_id, supplier_id)
    REFERENCES enterprise.suppliers (sandbox_id, id),
  FOREIGN KEY (sandbox_id, purchase_order_id)
    REFERENCES enterprise.purchase_orders (sandbox_id, id)
);

CREATE INDEX invoices_sandbox_order_status_idx
  ON enterprise.invoices (sandbox_id, purchase_order_id, status);

CREATE INDEX invoices_sandbox_supplier_status_idx
  ON enterprise.invoices (sandbox_id, supplier_id, status);

CREATE TABLE enterprise.invoice_lines (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  invoice_id uuid NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1 AND line_number <= 999),
  product_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 1 AND quantity <= 1000000),
  unit_price_minor bigint NOT NULL CHECK (
    unit_price_minor >= 0 AND unit_price_minor <= 1000000000000
  ),
  net_minor bigint NOT NULL CHECK (
    net_minor = quantity::bigint * unit_price_minor
    AND net_minor <= 1000000000000
  ),
  tax_rate_bp integer NOT NULL CHECK (tax_rate_bp >= 0 AND tax_rate_bp <= 10000),
  tax_minor bigint NOT NULL CHECK (
    tax_minor = (net_minor * tax_rate_bp + 5000) / 10000
  ),
  gross_minor bigint NOT NULL CHECK (
    gross_minor = net_minor + tax_minor
    AND gross_minor <= 1000000000000
  ),
  currency text NOT NULL CHECK (currency = 'EUR'),
  version integer NOT NULL CHECK (version >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, invoice_id, line_number),
  FOREIGN KEY (sandbox_id, invoice_id)
    REFERENCES enterprise.invoices (sandbox_id, id),
  FOREIGN KEY (sandbox_id, product_id)
    REFERENCES enterprise.products (sandbox_id, id)
);

CREATE INDEX invoice_lines_sandbox_product_idx
  ON enterprise.invoice_lines (sandbox_id, product_id, invoice_id);

CREATE TABLE enterprise.invoice_document_keys (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  invoice_id uuid NOT NULL,
  document_key text NOT NULL CHECK (char_length(document_key) BETWEEN 1 AND 200),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, document_key),
  UNIQUE (sandbox_id, content_sha256),
  FOREIGN KEY (sandbox_id, invoice_id)
    REFERENCES enterprise.invoices (sandbox_id, id)
);

CREATE INDEX invoice_document_keys_sandbox_invoice_idx
  ON enterprise.invoice_document_keys (sandbox_id, invoice_id);

REVOKE ALL ON enterprise.deliveries FROM PUBLIC;
REVOKE ALL ON enterprise.delivery_lines FROM PUBLIC;
REVOKE ALL ON enterprise.invoices FROM PUBLIC;
REVOKE ALL ON enterprise.invoice_lines FROM PUBLIC;
REVOKE ALL ON enterprise.invoice_document_keys FROM PUBLIC;

GRANT SELECT ON enterprise.deliveries TO enterprise_app;
GRANT SELECT ON enterprise.delivery_lines TO enterprise_app;
GRANT SELECT ON enterprise.invoices TO enterprise_app;
GRANT SELECT ON enterprise.invoice_lines TO enterprise_app;
GRANT SELECT ON enterprise.invoice_document_keys TO enterprise_app;
