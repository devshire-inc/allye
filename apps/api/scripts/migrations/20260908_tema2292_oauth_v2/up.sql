BEGIN;
CREATE TABLE oauth_provider_artifacts (
  model VARCHAR(64) NOT NULL,
  id_hash CHAR(64) NOT NULL,
  payload_ciphertext TEXT NOT NULL,
  expires_at TIMESTAMP(3),
  consumed_at TIMESTAMP(3),
  grant_id TEXT,
  uid_hash CHAR(64),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  interaction_user_id TEXT,
  csrf_hash CHAR(64),
  decided_at TIMESTAMP(3),
  PRIMARY KEY (model, id_hash)
);
CREATE INDEX oauth_provider_artifacts_grant_id_idx ON oauth_provider_artifacts(grant_id);
CREATE UNIQUE INDEX oauth_provider_artifacts_model_uid_hash_key ON oauth_provider_artifacts(model, uid_hash) WHERE uid_hash IS NOT NULL;
CREATE INDEX oauth_provider_artifacts_expires_at_idx ON oauth_provider_artifacts(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes TEXT[] NOT NULL,
  created_at TIMESTAMP(3) NOT NULL,
  expires_at TIMESTAMP(3) NOT NULL,
  revoked_at TIMESTAMP(3),
  revoked_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  revoke_reason TEXT,
  CONSTRAINT oauth_grants_lifetime_check CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '90 days'),
  CONSTRAINT oauth_grants_revocation_check CHECK ((revoked_at IS NULL AND revoke_reason IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL AND revoke_reason IN ('user_request','client_request','refresh_replay','security')))
);
CREATE INDEX oauth_grants_user_id_tenant_id_created_at_id_idx ON oauth_grants(user_id,tenant_id,created_at,id);
CREATE INDEX oauth_grants_client_id_resource_idx ON oauth_grants(client_id,resource);
COMMIT;
