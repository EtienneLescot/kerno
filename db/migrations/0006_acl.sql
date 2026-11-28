-- migrate:up
-- 0006_acl.sql
CREATE TYPE kerno.share_status AS ENUM ('pending','active','declined','revoked','expired');
CREATE TYPE kerno.grantee_type AS ENUM
  ('member_role','team','user','service_account','api_key','share');

CREATE TABLE kerno.shares (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grantor_org_id     uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  grantee_org_id     uuid REFERENCES kerno.orgs(id) ON DELETE CASCADE,  -- NULL tant que non accepté
  target_kind        text NOT NULL CHECK (target_kind IN ('org','domain','token')),
  target_domain      citext,
  token_hash         bytea UNIQUE CHECK (token_hash IS NULL OR octet_length(token_hash) = 32),
  status             kerno.share_status NOT NULL DEFAULT 'pending',
  label              text NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  message            text CHECK (length(message) <= 2000),
  invite_expires_at  timestamptz NOT NULL,
  access_expires_at  timestamptz,
  created_by         uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  accepted_by        uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  accepted_at        timestamptz,
  ended_by           uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  ended_by_org_id    uuid REFERENCES kerno.orgs(id) ON DELETE SET NULL,
  ended_at           timestamptz,
  CHECK (grantee_org_id IS DISTINCT FROM grantor_org_id),
  CHECK (target_kind <> 'org'    OR grantee_org_id IS NOT NULL),
  CHECK (target_kind <> 'domain' OR target_domain  IS NOT NULL),
  CHECK (target_kind <> 'token'  OR token_hash     IS NOT NULL),
  CHECK (status <> 'active'      OR (grantee_org_id IS NOT NULL AND accepted_at IS NOT NULL)),
  CHECK (access_expires_at IS NULL OR access_expires_at > created_at)
);
CREATE INDEX shares_grantor_idx ON kerno.shares(grantor_org_id, status);
CREATE INDEX shares_grantee_idx ON kerno.shares(grantee_org_id, status) WHERE grantee_org_id IS NOT NULL;
CREATE INDEX shares_domain_pending_idx ON kerno.shares(target_domain)
  WHERE status = 'pending' AND target_kind = 'domain';
-- Un seul partage actif ou en attente par couple d'orgs et libellé.
CREATE UNIQUE INDEX shares_pair_label_uniq ON kerno.shares(grantor_org_id, grantee_org_id, label)
  WHERE status IN ('pending','active') AND grantee_org_id IS NOT NULL;

CREATE TABLE kerno.grants (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                      uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  pattern                     text NOT NULL CHECK (kerno.is_valid_pattern(pattern)),
  effect                      text NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow','deny')),
  perms                       smallint NOT NULL CHECK (perms BETWEEN 1 AND 31),
  grantee_type                kerno.grantee_type NOT NULL,
  grantee_role                text CHECK (grantee_role IN ('member','agent-service')),
  grantee_team_id             uuid,
  grantee_user_id             uuid,
  grantee_service_account_id  uuid,
  grantee_api_key_id          uuid,
  grantee_share_id            uuid REFERENCES kerno.shares(id) ON DELETE CASCADE,
  ops_billed_to               text CHECK (ops_billed_to IN ('owner','consumer')),  -- défaut API : 'consumer'
  expires_at                  timestamptz,
  created_by                  uuid REFERENCES auth."user"(id) ON DELETE SET NULL,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  revoked_at                  timestamptz,
  revoked_by                  uuid REFERENCES auth."user"(id) ON DELETE SET NULL,

  -- Exactement un bénéficiaire, cohérent avec grantee_type
  CONSTRAINT grants_one_grantee CHECK (
    num_nonnulls(grantee_role, grantee_team_id, grantee_user_id,
                 grantee_service_account_id, grantee_api_key_id, grantee_share_id) = 1
    AND (grantee_type <> 'member_role'     OR grantee_role IS NOT NULL)
    AND (grantee_type <> 'team'            OR grantee_team_id IS NOT NULL)
    AND (grantee_type <> 'user'            OR grantee_user_id IS NOT NULL)
    AND (grantee_type <> 'service_account' OR grantee_service_account_id IS NOT NULL)
    AND (grantee_type <> 'api_key'         OR grantee_api_key_id IS NOT NULL)
    AND (grantee_type <> 'share'           OR grantee_share_id IS NOT NULL)
  ),
  -- Grants externes : jamais `admin` (pas de re-partage), jamais sur un montage '@...'
  CONSTRAINT grants_share_rules CHECK (
    grantee_type <> 'share' OR ((perms & 16) = 0 AND pattern NOT LIKE '@%')
  ),
  -- Imputation des opérations du partenaire : obligatoire sur un grant de partage `allow`, interdite ailleurs
  CONSTRAINT grants_billing_rules CHECK (
    (grantee_type = 'share' AND effect = 'allow') = (ops_billed_to IS NOT NULL)
  ),
  -- Les FK composites garantissent que le bénéficiaire interne appartient à la même org
  FOREIGN KEY (grantee_team_id, org_id) REFERENCES auth.team(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, grantee_user_id) REFERENCES auth.member(organization_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (grantee_service_account_id, org_id) REFERENCES kerno.service_accounts(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (grantee_api_key_id, org_id) REFERENCES kerno.api_keys(id, org_id) ON DELETE CASCADE
);

-- Le share référencé doit être émis par la même org (trigger : contrainte inter-tables)
CREATE FUNCTION kerno.check_share_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.grantee_share_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM kerno.shares s
       WHERE s.id = NEW.grantee_share_id AND s.grantor_org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'share grant must belong to the grantor org' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER grants_share_owner BEFORE INSERT OR UPDATE ON kerno.grants
  FOR EACH ROW EXECUTE FUNCTION kerno.check_share_grant();

CREATE INDEX grants_org_active_idx ON kerno.grants(org_id) WHERE revoked_at IS NULL;
CREATE INDEX grants_share_idx ON kerno.grants(grantee_share_id) WHERE grantee_share_id IS NOT NULL;
CREATE UNIQUE INDEX grants_dedup_uniq ON kerno.grants (
  org_id, pattern, effect, grantee_type,
  COALESCE(grantee_role, grantee_team_id::text, grantee_user_id::text,
           grantee_service_account_id::text, grantee_api_key_id::text, grantee_share_id::text)
) WHERE revoked_at IS NULL;

-- Transactional outbox control plane → Valkey (bump aclv, sync config de facturation, éviction d'auth)
CREATE TABLE kerno.valkey_sync_outbox (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('aclv_bump','cfg_sync','capx_clear','auth_evict','read_only')),
  payload     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  attempts    integer NOT NULL DEFAULT 0
);
CREATE INDEX valkey_sync_pending_idx ON kerno.valkey_sync_outbox(id) WHERE done_at IS NULL;

-- migrate:down
DROP TABLE IF EXISTS kerno.valkey_sync_outbox, kerno.grants, kerno.shares CASCADE;
DROP FUNCTION IF EXISTS kerno.check_share_grant();
DROP TYPE IF EXISTS kerno.grantee_type;
DROP TYPE IF EXISTS kerno.share_status;
