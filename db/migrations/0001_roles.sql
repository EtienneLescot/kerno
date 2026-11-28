-- migrate:up
-- 0001_roles.sql (exécuté par le compte d'administration du service managé).
-- Les rôles sont des objets de cluster : création idempotente.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('kerno_migrator', 'NOLOGIN'),            -- propriétaire des objets
      ('kerno_control',  'LOGIN'),              -- control plane, soumis à la RLS
      ('kerno_bus',      'LOGIN BYPASSRLS'),    -- data plane : SELECT restreint
      ('kerno_worker',   'LOGIN BYPASSRLS'),    -- persister / jobs
      ('kerno_retention','LOGIN BYPASSRLS'),    -- seule habilitation à purger l'audit
      ('kerno_readonly', 'LOGIN')               -- support / audit, soumis à la RLS
    ) AS t(name, opts) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.name) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I %s', r.name, r.opts);
      EXCEPTION WHEN insufficient_privilege THEN
        -- Serverless SQL : pas de CREATE ROLE ; cloisonnement par RLS + kerno.rls_bypass() (0018).
        RAISE NOTICE 'role % not created (insufficient privilege)', r.name;
        RETURN;
      END;
    END IF;
  END LOOP;
END $$;

-- migrate:down
-- Les rôles sont des objets de cluster partagés : ils ne sont pas supprimés au rollback.
SELECT 1;
