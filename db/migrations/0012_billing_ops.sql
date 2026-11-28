-- migrate:up
-- 0012_billing_ops.sql : privilèges des jobs de facturation (M4) et de rétention.
-- Worker : destinataires des alertes et des relances (e-mails des owners/admins), statut des orgs.
GRANT SELECT ON auth.member TO kerno_worker;
GRANT SELECT (id, email, name) ON auth."user" TO kerno_worker;
-- Rétention : purge de l'audit (DELETE déjà accordé), ligne `audit.purged` chaînée, minimisation des IP.
GRANT SELECT, INSERT, UPDATE ON kerno.audit_heads TO kerno_retention;
GRANT UPDATE (ip, user_agent) ON kerno.audit_log TO kerno_retention;
GRANT SELECT ON kerno.billing_configs, kerno.orgs TO kerno_retention;
-- Drapeau capx posé de façon transactionnelle (webhooks Stripe, retour en free).
ALTER TABLE kerno.valkey_sync_outbox DROP CONSTRAINT valkey_sync_outbox_kind_check;
ALTER TABLE kerno.valkey_sync_outbox ADD CONSTRAINT valkey_sync_outbox_kind_check
  CHECK (kind IN ('aclv_bump','cfg_sync','capx_clear','capx_set','auth_evict','read_only'));
-- Recherche du compte par client Stripe (index déjà créé par la contrainte UNIQUE).
CREATE INDEX IF NOT EXISTS stripe_webhook_events_type_idx ON kerno.stripe_webhook_events(type, stripe_created_at);

-- migrate:down
DELETE FROM kerno.valkey_sync_outbox WHERE kind = 'capx_set';
ALTER TABLE kerno.valkey_sync_outbox DROP CONSTRAINT valkey_sync_outbox_kind_check;
ALTER TABLE kerno.valkey_sync_outbox ADD CONSTRAINT valkey_sync_outbox_kind_check
  CHECK (kind IN ('aclv_bump','cfg_sync','capx_clear','auth_evict','read_only'));
DROP INDEX IF EXISTS kerno.stripe_webhook_events_type_idx;
REVOKE SELECT ON kerno.billing_configs, kerno.orgs FROM kerno_retention;
REVOKE UPDATE (ip, user_agent) ON kerno.audit_log FROM kerno_retention;
REVOKE SELECT, INSERT, UPDATE ON kerno.audit_heads FROM kerno_retention;
REVOKE SELECT (id, email, name) ON auth."user" FROM kerno_worker;
REVOKE SELECT ON auth.member FROM kerno_worker;
