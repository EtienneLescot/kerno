-- migrate:up
-- 0008_audit.sql
CREATE TABLE kerno.audit_heads (
  org_id     uuid PRIMARY KEY,
  seq        bigint NOT NULL,
  hash       bytea  NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kerno.audit_log (
  org_id          uuid NOT NULL,
  seq             bigint NOT NULL,                 -- séquence par org, sans trou
  occurred_at     timestamptz NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  actor_type      text NOT NULL CHECK (actor_type IN
                    ('user','api_key','service_account','system','stripe','support')),
  actor_id        text,
  actor_org_id    uuid,                            -- ≠ org_id pour une action d'un partenaire
  action          text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  resource        text,                            -- chemin de topic, id de grant, de clé...
  topic_version   bigint,
  content_sha256  bytea,                           -- empreinte, jamais le contenu
  outcome         text NOT NULL CHECK (outcome IN ('success','denied','conflict','error')),
  request_id      text,
  ip              inet,
  user_agent      text,
  details         jsonb NOT NULL DEFAULT '{}',
  prev_hash       bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash            bytea NOT NULL CHECK (octet_length(hash) = 32),
  PRIMARY KEY (org_id, seq, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX audit_org_time_idx   ON kerno.audit_log(org_id, occurred_at DESC);
CREATE INDEX audit_org_action_idx ON kerno.audit_log(org_id, action, occurred_at DESC);
CREATE INDEX audit_resource_idx   ON kerno.audit_log(org_id, resource, occurred_at DESC);

-- Création des partitions mensuelles (appelée chaque jour par le worker)
CREATE FUNCTION kerno.ensure_monthly_partitions(parent regclass, months_ahead int)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE m date; name text;
BEGIN
  FOR i IN 0..months_ahead LOOP
    m := date_trunc('month', now() + make_interval(months => i))::date;
    name := format('%s_%s', parent::text, to_char(m, 'YYYYMM'));
    EXECUTE format('CREATE TABLE IF NOT EXISTS %s PARTITION OF %s FOR VALUES FROM (%L) TO (%L)',
                   name, parent, m, (m + interval '1 month')::date);
  END LOOP;
END $$;
SELECT kerno.ensure_monthly_partitions('kerno.audit_log', 3);
SELECT kerno.ensure_monthly_partitions('kerno.topic_events', 3);

-- migrate:down
DROP TABLE IF EXISTS kerno.audit_log, kerno.audit_heads CASCADE;
DROP FUNCTION IF EXISTS kerno.ensure_monthly_partitions(regclass, int);
