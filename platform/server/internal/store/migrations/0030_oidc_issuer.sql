-- Existing bindings have no verified issuer. Keep their subject so they
-- require explicit re-binding instead of accepting a new identity by name.
ALTER TABLE users ADD COLUMN external_issuer TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX idx_users_oidc_identity ON users (external_issuer, external_dn)
  WHERE auth_source = 'oidc' AND external_issuer <> '' AND external_dn IS NOT NULL;
