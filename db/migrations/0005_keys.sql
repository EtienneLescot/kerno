-- migrate:up
-- 0005_keys.sql
CREATE TABLE kerno.service_accounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  description  text,
  created_by   uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  disabled_at  timestamptz,
  UNIQUE (org_id, name),
  UNIQUE (id, org_id)
);

CREATE TABLE kerno.api_keys (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                     uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  key_id                     text NOT NULL UNIQUE CHECK (key_id ~ '^[a-z2-7]{16}$'), -- partie publique
  environment                text NOT NULL CHECK (environment IN ('live','test')),
  secret_hash                bytea NOT NULL CHECK (octet_length(secret_hash) = 32),  -- HMAC-SHA-256
  pepper_version             smallint NOT NULL CHECK (pepper_version > 0),
  name                       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  owner_user_id              uuid,
  owner_service_account_id   uuid,
  created_by                 uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  expires_at                 timestamptz,
  last_used_at               timestamptz,                    -- mis à jour par lot (≤ 1/min/clé)
  rate_limit_rps             integer CHECK (rate_limit_rps > 0),   -- ≤ garde-fou du compte, vérifié applicativement
  rate_limit_burst           integer CHECK (rate_limit_burst > 0),
  rotated_from               uuid REFERENCES kerno.api_keys(id) ON DELETE SET NULL,
  revoked_at                 timestamptz,
  revoked_by                 uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  revoke_reason              text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  CHECK (num_nonnulls(owner_user_id, owner_service_account_id) <= 1),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  -- Le propriétaire humain doit être membre de l'org : le retirer de l'org supprime ses clés.
  FOREIGN KEY (org_id, owner_user_id)
    REFERENCES auth.member(organization_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (owner_service_account_id, org_id)
    REFERENCES kerno.service_accounts(id, org_id) ON DELETE CASCADE
);
CREATE INDEX api_keys_org_active_idx ON kerno.api_keys(org_id) WHERE revoked_at IS NULL;
CREATE INDEX api_keys_expiry_idx ON kerno.api_keys(expires_at)
  WHERE expires_at IS NOT NULL AND revoked_at IS NULL;

-- Scopes : plafond des droits de la clé. Effectif = scopes ∩ droits du propriétaire (§3).
CREATE TABLE kerno.api_key_scopes (
  api_key_id  uuid NOT NULL REFERENCES kerno.api_keys(id) ON DELETE CASCADE,
  pattern     text NOT NULL CHECK (kerno.is_valid_pattern(pattern)),
  perms       smallint NOT NULL CHECK (perms BETWEEN 1 AND 31),
  PRIMARY KEY (api_key_id, pattern)
);

-- migrate:down
DROP TABLE IF EXISTS kerno.api_key_scopes, kerno.api_keys, kerno.service_accounts CASCADE;
