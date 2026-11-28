-- migrate:up
-- 0004_orgs_billing.sql
CREATE TYPE kerno.org_status   AS ENUM ('active','past_due','restricted','suspended','deleting');
CREATE TYPE kerno.billing_mode AS ENUM ('free','payg','enterprise');

CREATE FUNCTION kerno.valid_thresholds(t smallint[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_length(t, 1), 0) <= 10
     AND NOT EXISTS (SELECT 1 FROM unnest(t) WITH ORDINALITY a(v, i)
                     WHERE v < 1 OR v > 100
                        OR (i > 1 AND v <= t[i - 1]))      -- strictement croissants
$$;

-- Barèmes versionnés : un compte référence le barème en vigueur à son activation
CREATE TABLE kerno.pricing_catalog (
  id                          text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{3,40}$'),  -- ex. 'payg-eur-2026-11'
  currency                    char(3) NOT NULL DEFAULT 'eur' CHECK (currency ~ '^[a-z]{3}$'),
  free_ops_per_month          bigint NOT NULL CHECK (free_ops_per_month >= 0),        -- 25 000
  free_storage_mib_hours      bigint NOT NULL CHECK (free_storage_mib_hours >= 0),    -- 72 000
  free_storage_bytes_hard     bigint NOT NULL CHECK (free_storage_bytes_hard > 0),    -- 104 857 600 (mode free)
  price_per_op_ucents         bigint NOT NULL CHECK (price_per_op_ucents >= 0),       -- micro-centimes
  price_per_mib_hour_ucents   bigint NOT NULL CHECK (price_per_mib_hour_ucents >= 0),
  stripe_meter_ops_id         text,          -- meter 'kerno.operations'
  stripe_meter_storage_id     text,          -- meter 'kerno.storage_bytes'
  stripe_price_ops_id         text UNIQUE,
  stripe_price_storage_id     text UNIQUE,
  is_default                  boolean NOT NULL DEFAULT false,
  created_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pricing_catalog_default_uniq ON kerno.pricing_catalog(currency) WHERE is_default;

CREATE TABLE kerno.orgs (
  id                     uuid PRIMARY KEY REFERENCES auth.organization(id) ON DELETE RESTRICT,
  status                 kerno.org_status NOT NULL DEFAULT 'active',
  member_baseline_perms  smallint NOT NULL DEFAULT 1                    -- read
                         CHECK (member_baseline_perms BETWEEN 0 AND 15),  -- jamais admin
  allow_inbound_shares   boolean NOT NULL DEFAULT true,
  allow_outbound_shares  boolean NOT NULL DEFAULT true,
  require_cas            boolean NOT NULL DEFAULT false,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  deletion_requested_at  timestamptz
);
CREATE INDEX orgs_status_idx ON kerno.orgs(status) WHERE status <> 'active';
CREATE TRIGGER orgs_touch BEFORE UPDATE ON kerno.orgs
  FOR EACH ROW EXECUTE FUNCTION kerno.touch_updated_at();

CREATE TABLE kerno.billing_configs (
  org_id                      uuid PRIMARY KEY REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  mode                        kerno.billing_mode NOT NULL DEFAULT 'free',
  pricing_id                  text NOT NULL REFERENCES kerno.pricing_catalog(id),
  stripe_customer_id          text UNIQUE,
  stripe_subscription_id      text UNIQUE,
  stripe_subscription_status  text,
  stripe_item_ops_id          text,
  stripe_item_storage_id      text,
  stripe_cap_alert_id         text,                       -- alerte Stripe de secours (§4.6)
  -- Plafond de dépenses
  monthly_spend_cap_cents     bigint CHECK (monthly_spend_cap_cents >= 0),  -- NULL = aucun plafond
  cap_mode                    text NOT NULL DEFAULT 'hard' CHECK (cap_mode IN ('hard','notify')),
  alert_thresholds            smallint[] NOT NULL DEFAULT '{50,80,100}'
                              CHECK (kerno.valid_thresholds(alert_thresholds)),
  alert_emails                citext[] NOT NULL DEFAULT '{}' CHECK (cardinality(alert_emails) <= 10),
  -- Garde-fous techniques (valeurs par défaut selon le mode, surchargeables par contrat)
  rps                         integer NOT NULL CHECK (rps > 0),
  burst                       integer NOT NULL CHECK (burst >= 1),
  key_rps                     integer NOT NULL CHECK (key_rps > 0),
  key_burst                   integer NOT NULL CHECK (key_burst >= 1),
  storage_ceiling_bytes       bigint  NOT NULL CHECK (storage_ceiling_bytes > 0),
  max_topic_bytes             integer NOT NULL CHECK (max_topic_bytes > 0),
  max_entry_bytes             integer NOT NULL CHECK (max_entry_bytes > 0),
  history_maxlen              integer NOT NULL CHECK (history_maxlen BETWEEN 10 AND 100000),
  default_ttl_seconds         integer CHECK (default_ttl_seconds > 0),
  max_claim_seconds           integer NOT NULL CHECK (max_claim_seconds > 0),
  audit_retention_days        integer NOT NULL CHECK (audit_retention_days > 0),
  revision_retention_days     integer NOT NULL CHECK (revision_retention_days > 0),
  durability_replicated       boolean NOT NULL DEFAULT false,
  -- Cycle de vie
  current_period_start        timestamptz,
  current_period_end          timestamptz,
  past_due_since              timestamptz,
  source_event_created        timestamptz,             -- anti-désordre des webhooks
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CHECK (mode <> 'payg' OR (stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL
                            AND stripe_item_ops_id IS NOT NULL AND stripe_item_storage_id IS NOT NULL)),
  CHECK (mode <> 'free' OR monthly_spend_cap_cents IS NULL)   -- en free le plafond est implicite (0 €)
);
CREATE INDEX billing_configs_mode_idx ON kerno.billing_configs(mode);
CREATE TRIGGER billing_configs_touch BEFORE UPDATE ON kerno.billing_configs
  FOR EACH ROW EXECUTE FUNCTION kerno.touch_updated_at();

CREATE TABLE kerno.org_domains (
  org_id              uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  domain              citext NOT NULL CHECK (domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'),
  verification_token  text NOT NULL,              -- publié en TXT _kerno-verify.<domain>
  verified_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, domain)
);
-- Un domaine vérifié appartient à une seule org.
CREATE UNIQUE INDEX org_domains_verified_uniq ON kerno.org_domains(domain)
  WHERE verified_at IS NOT NULL;

-- migrate:down
DROP TABLE IF EXISTS kerno.org_domains, kerno.billing_configs, kerno.orgs, kerno.pricing_catalog CASCADE;
DROP FUNCTION IF EXISTS kerno.valid_thresholds(smallint[]);
DROP TYPE IF EXISTS kerno.billing_mode;
DROP TYPE IF EXISTS kerno.org_status;
