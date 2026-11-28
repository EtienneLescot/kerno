-- migrate:up
-- 0013_org_purge.sql : purge définitive des organisations supprimées (J+30) par kerno_retention.
-- Les tables filles sont effacées par les ON DELETE CASCADE (déclencheurs RI exécutés avec les droits
-- du propriétaire, hors RLS) : seules les tables racines reçoivent un droit DELETE.
GRANT DELETE ON kerno.orgs, kerno.audit_heads TO kerno_retention;
GRANT SELECT (id) ON auth.organization TO kerno_retention;
GRANT DELETE ON auth.organization TO kerno_retention;

-- migrate:down
REVOKE DELETE ON auth.organization FROM kerno_retention;
REVOKE SELECT (id) ON auth.organization FROM kerno_retention;
REVOKE DELETE ON kerno.orgs, kerno.audit_heads FROM kerno_retention;
