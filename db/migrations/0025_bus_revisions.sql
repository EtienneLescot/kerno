-- migrate:up
-- 0025_bus_revisions.sql : le data plane lit les révisions durables pour montrer l'historique d'un
-- topic et les différences entre versions (memory_history, memory_diff, memory_read version=N).
-- Lecture seule, dans le contexte RLS de l'org propriétaire. Sur Serverless SQL (sans rôles Kerno),
-- rien à faire : l'accès passe par les permissions IAM de la base.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'GRANT SELECT ON kerno.topic_revisions TO kerno_bus';
  END IF;
END $$;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'REVOKE SELECT ON kerno.topic_revisions FROM kerno_bus';
  END IF;
END $$;
