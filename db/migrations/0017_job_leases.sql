-- migrate:up
-- 0017_job_leases.sql : baux d'exécution des tâches planifiées (une seule instance active), à la
-- place des verrous consultatifs, non garantis derrière le pooler de Serverless SQL.
CREATE TABLE kerno.job_leases (
  name        text PRIMARY KEY,
  holder      text NOT NULL,
  expires_at  timestamptz NOT NULL
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_worker') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.job_leases TO kerno_worker, kerno_control, kerno_retention';
  END IF;
END $$;

-- migrate:down
DROP TABLE IF EXISTS kerno.job_leases;
