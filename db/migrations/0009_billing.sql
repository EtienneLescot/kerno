-- migrate:up
-- 0009_billing.sql
-- Fenêtres d'usage agrégées depuis Valkey (§4.7). Granularités :
--   ops     / 'hour' : un seau horaire (window_id = YYYYMMDDHH, UTC)        → transmis à Stripe
--   storage / 'roll' : une fenêtre de roulement de 15 min (window_id = YYYYMMDDTHHMM) → interne
--   storage / 'day'  : agrégat quotidien des 'roll' (window_id = YYYYMMDD)  → transmis à Stripe
CREATE TABLE kerno.usage_rollups (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id             uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  meter              text NOT NULL CHECK (meter IN ('ops','storage')),
  granularity        text NOT NULL CHECK (granularity IN ('hour','roll','day')),
  window_id          text NOT NULL CHECK (window_id ~ '^[0-9]{8}(T?[0-9]{2}([0-9]{2})?)?$'),
  period             char(6) NOT NULL CHECK (period ~ '^[0-9]{6}$'),     -- YYYYMM (UTC)
  window_start       timestamptz NOT NULL,
  window_end         timestamptz NOT NULL,
  quantity           numeric(30,3) NOT NULL CHECK (quantity >= 0),       -- ops, ou octets·secondes
  avg_bytes          bigint CHECK (avg_bytes >= 0),                      -- storage uniquement
  peak_bytes         bigint CHECK (peak_bytes >= 0),
  units              bigint CHECK (units >= 0),                          -- unités Stripe, après plafond
  waived_units       bigint NOT NULL DEFAULT 0 CHECK (waived_units >= 0),-- unités non facturées (plafond)
  stripe_identifier  text UNIQUE,
  reported_at        timestamptz,
  report_attempts    integer NOT NULL DEFAULT 0,
  next_attempt_at    timestamptz,
  last_error         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, meter, granularity, window_id),
  CHECK (window_end > window_start),
  CHECK ((meter = 'ops' AND granularity = 'hour') OR (meter = 'storage' AND granularity IN ('roll','day'))),
  CHECK ((meter = 'storage') = (avg_bytes IS NOT NULL)),
  CHECK (granularity <> 'roll' OR (units IS NULL AND stripe_identifier IS NULL)),
  CHECK (reported_at IS NULL OR (units IS NOT NULL AND stripe_identifier IS NOT NULL))
);
CREATE INDEX usage_rollups_to_report_idx ON kerno.usage_rollups(next_attempt_at NULLS FIRST, id)
  WHERE reported_at IS NULL AND units IS NOT NULL;
CREATE INDEX usage_rollups_period_idx ON kerno.usage_rollups(org_id, period, meter, granularity);
CREATE INDEX usage_rollups_day_pending_idx ON kerno.usage_rollups(org_id, window_start)
  WHERE granularity = 'roll';

-- Cumuls par période : base du calcul déterministe des unités et du plafond (§4.7.3)
CREATE TABLE kerno.usage_periods (
  org_id             uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  period             char(6) NOT NULL CHECK (period ~ '^[0-9]{6}$'),
  meter              text NOT NULL CHECK (meter IN ('ops','storage')),
  quantity_total     numeric(30,3) NOT NULL DEFAULT 0 CHECK (quantity_total >= 0),
  units_total        bigint NOT NULL DEFAULT 0 CHECK (units_total >= 0),   -- unités attribuées (facturables)
  waived_total       bigint NOT NULL DEFAULT 0 CHECK (waived_total >= 0),
  closed_at          timestamptz,                                          -- période close (facture finalisée)
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, period, meter)
);

-- Alertes de dépenses déjà émises (une par seuil, par période)
CREATE TABLE kerno.billing_alerts (
  org_id        uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  period        char(6) NOT NULL CHECK (period ~ '^[0-9]{6}$'),
  kind          text NOT NULL CHECK (kind IN ('threshold','cap_reached','free_tier_reached','stripe_alert')),
  threshold     smallint NOT NULL DEFAULT 0 CHECK (threshold BETWEEN 0 AND 100),
  spend_cents   bigint NOT NULL CHECK (spend_cents >= 0),
  triggered_at  timestamptz NOT NULL DEFAULT now(),
  notified_at   timestamptz,
  PRIMARY KEY (org_id, period, kind, threshold)
);

-- Journal idempotent des webhooks Stripe
CREATE TABLE kerno.stripe_webhook_events (
  id                  text PRIMARY KEY CHECK (id LIKE 'evt\_%'),
  type                text NOT NULL,
  api_version         text,
  livemode            boolean NOT NULL,
  stripe_created_at   timestamptz NOT NULL,
  received_at         timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  attempts            integer NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz,
  last_error          text,
  org_id              uuid REFERENCES kerno.orgs(id) ON DELETE SET NULL,
  payload             jsonb NOT NULL
);
CREATE INDEX stripe_webhook_events_pending_idx ON kerno.stripe_webhook_events(next_attempt_at NULLS FIRST)
  WHERE processed_at IS NULL;
CREATE INDEX stripe_webhook_events_org_idx ON kerno.stripe_webhook_events(org_id, stripe_created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS kerno.stripe_webhook_events, kerno.billing_alerts, kerno.usage_periods, kerno.usage_rollups CASCADE;
