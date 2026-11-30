-- F50 cost administration: record the settlement basis so the admin usage view
-- can show provider-reported cost separately from conservative tariff estimates.
-- Historical rows remain unchanged (NULL basis is reported as legacy/unknown).

ALTER TABLE nexus.model_calls
  ADD COLUMN settled_basis text;

ALTER TABLE nexus.model_calls
  ADD CONSTRAINT model_calls_settled_basis_check CHECK (
    settled_basis IS NULL OR settled_basis IN ('estimated', 'reported', 'replay')
  );

-- The worker owns ledger settlement; column-level grants from F14 must include
-- the new basis column explicitly.
GRANT UPDATE (settled_basis) ON nexus.model_calls TO nexus_worker;
