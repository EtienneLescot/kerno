-- migrate:up
-- 0010_rls.sql
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_accounts','api_keys','grants','org_domains','topics',
                           'topic_revisions','topic_events','audit_log','billing_configs',
                           'usage_rollups','usage_periods','billing_alerts','org_seq_floor'] LOOP
    EXECUTE format('ALTER TABLE kerno.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE kerno.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON kerno.%I
                      USING (org_id = kerno.current_org())
                      WITH CHECK (org_id = kerno.current_org())$p$, t);
  END LOOP;
END $$;

ALTER TABLE kerno.orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE kerno.orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kerno.orgs
  USING (id = kerno.current_org()) WITH CHECK (id = kerno.current_org());

-- Scopes de clés : isolés via la clé parente
ALTER TABLE kerno.api_key_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE kerno.api_key_scopes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kerno.api_key_scopes
  USING (EXISTS (SELECT 1 FROM kerno.api_keys k
                 WHERE k.id = api_key_id AND k.org_id = kerno.current_org()));

-- Shares : visibles par les deux parties
ALTER TABLE kerno.shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE kerno.shares FORCE ROW LEVEL SECURITY;
CREATE POLICY share_parties ON kerno.shares
  USING (grantor_org_id = kerno.current_org() OR grantee_org_id = kerno.current_org())
  WITH CHECK (grantor_org_id = kerno.current_org());

-- L'org réceptrice lit le périmètre des grants d'un share dont elle est partie
CREATE POLICY share_grantee_read ON kerno.grants FOR SELECT
  USING (grantee_share_id IN (SELECT id FROM kerno.shares
                              WHERE grantee_org_id = kerno.current_org() AND status = 'active'));

-- Privilèges
GRANT USAGE ON SCHEMA auth, kerno TO kerno_control, kerno_bus, kerno_worker, kerno_readonly, kerno_retention;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO kerno_control;
GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.orgs, kerno.org_domains, kerno.service_accounts,
      kerno.api_keys, kerno.api_key_scopes, kerno.shares, kerno.grants, kerno.billing_configs,
      kerno.stripe_webhook_events, kerno.valkey_sync_outbox TO kerno_control;
GRANT SELECT ON kerno.pricing_catalog, kerno.topics, kerno.topic_revisions, kerno.topic_events,
      kerno.usage_rollups, kerno.usage_periods, kerno.billing_alerts TO kerno_control;
GRANT SELECT ON kerno.audit_log TO kerno_control, kerno_readonly;
GRANT INSERT ON kerno.audit_log TO kerno_control;           -- événements IAM / facturation
GRANT SELECT, INSERT, UPDATE ON kerno.audit_heads TO kerno_control, kerno_worker;

-- Data plane : lecture seule de ce qui sert à authentifier et autoriser
GRANT SELECT ON kerno.orgs, kerno.billing_configs, kerno.pricing_catalog, kerno.api_keys, kerno.api_key_scopes,
      kerno.service_accounts, kerno.grants, kerno.shares, auth.organization,
      auth.member, auth.team_member TO kerno_bus;
GRANT UPDATE (last_used_at) ON kerno.api_keys TO kerno_bus;

-- Worker : miroir, audit (INSERT seul), jobs
GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.topics, kerno.topic_revisions, kerno.topic_events,
      kerno.org_seq_floor, kerno.usage_rollups, kerno.usage_periods, kerno.billing_alerts,
      kerno.stripe_webhook_events, kerno.valkey_sync_outbox TO kerno_worker;
GRANT SELECT, INSERT ON kerno.audit_log TO kerno_worker;
GRANT SELECT, UPDATE ON kerno.api_keys, kerno.shares, kerno.orgs TO kerno_worker;  -- expirations
GRANT SELECT ON kerno.pricing_catalog, kerno.grants TO kerno_worker;
GRANT SELECT, UPDATE ON kerno.billing_configs TO kerno_worker;   -- statuts d'impayé, période

GRANT SELECT, DELETE ON kerno.audit_log, kerno.topic_revisions, kerno.topic_events TO kerno_retention;
GRANT INSERT ON kerno.audit_log TO kerno_retention;
REVOKE UPDATE, DELETE, TRUNCATE ON kerno.audit_log FROM PUBLIC, kerno_control, kerno_worker, kerno_readonly;

-- migrate:down
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_accounts','api_keys','grants','org_domains','topics','topic_revisions',
    'topic_events','audit_log','billing_configs','usage_rollups','usage_periods','billing_alerts',
    'org_seq_floor','orgs','api_key_scopes','shares'] LOOP
    EXECUTE format('ALTER TABLE kerno.%I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE kerno.%I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS tenant_isolation ON kerno.service_accounts;
DROP POLICY IF EXISTS tenant_isolation ON kerno.api_keys;
DROP POLICY IF EXISTS tenant_isolation ON kerno.grants;
DROP POLICY IF EXISTS share_grantee_read ON kerno.grants;
DROP POLICY IF EXISTS tenant_isolation ON kerno.org_domains;
DROP POLICY IF EXISTS tenant_isolation ON kerno.topics;
DROP POLICY IF EXISTS tenant_isolation ON kerno.topic_revisions;
DROP POLICY IF EXISTS tenant_isolation ON kerno.topic_events;
DROP POLICY IF EXISTS tenant_isolation ON kerno.audit_log;
DROP POLICY IF EXISTS tenant_isolation ON kerno.billing_configs;
DROP POLICY IF EXISTS tenant_isolation ON kerno.usage_rollups;
DROP POLICY IF EXISTS tenant_isolation ON kerno.usage_periods;
DROP POLICY IF EXISTS tenant_isolation ON kerno.billing_alerts;
DROP POLICY IF EXISTS tenant_isolation ON kerno.org_seq_floor;
DROP POLICY IF EXISTS tenant_isolation ON kerno.orgs;
DROP POLICY IF EXISTS tenant_isolation ON kerno.api_key_scopes;
DROP POLICY IF EXISTS share_parties ON kerno.shares;
REVOKE ALL ON ALL TABLES IN SCHEMA auth, kerno FROM kerno_control, kerno_bus, kerno_worker, kerno_readonly, kerno_retention;
REVOKE USAGE ON SCHEMA auth, kerno FROM kerno_control, kerno_bus, kerno_worker, kerno_readonly, kerno_retention;
