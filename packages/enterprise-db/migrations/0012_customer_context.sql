CREATE TABLE enterprise.customer_terms (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  customer_id uuid NOT NULL,
  return_window_days integer NOT NULL CHECK (return_window_days >= 0 AND return_window_days <= 60),
  replacement_window_days integer NOT NULL CHECK (
    replacement_window_days >= 0 AND replacement_window_days <= 60
  ),
  address_change_before_dispatch boolean NOT NULL,
  payment_terms text NOT NULL CHECK (char_length(payment_terms) BETWEEN 1 AND 200),
  currency text NOT NULL CHECK (currency = 'EUR'),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  UNIQUE (sandbox_id, customer_id),
  FOREIGN KEY (sandbox_id, customer_id)
    REFERENCES enterprise.customers (sandbox_id, id)
);

CREATE TABLE enterprise.customer_communications (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES enterprise.sandboxes(id),
  customer_id uuid NOT NULL,
  sales_order_id uuid NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  channel text NOT NULL CHECK (channel IN ('email', 'phone', 'portal')),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  occurred_at timestamptz NOT NULL,
  record_origin text NOT NULL CHECK (record_origin IN ('seed_prior', 'runtime')),
  seed_tag text NULL CHECK (seed_tag IS NULL OR char_length(seed_tag) BETWEEN 1 AND 64),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (sandbox_id, id),
  FOREIGN KEY (sandbox_id, customer_id)
    REFERENCES enterprise.customers (sandbox_id, id),
  FOREIGN KEY (sandbox_id, sales_order_id)
    REFERENCES enterprise.sales_orders (sandbox_id, id),
  CHECK ((record_origin = 'seed_prior') = (seed_tag IS NOT NULL))
);

CREATE INDEX customer_communications_sandbox_customer_idx
  ON enterprise.customer_communications (sandbox_id, customer_id, occurred_at DESC, id DESC);

REVOKE ALL ON enterprise.customer_terms FROM PUBLIC;
REVOKE ALL ON enterprise.customer_communications FROM PUBLIC;

GRANT SELECT ON enterprise.customer_terms TO enterprise_app;
GRANT SELECT ON enterprise.customer_communications TO enterprise_app;
