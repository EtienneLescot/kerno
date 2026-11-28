-- migrate:up
-- 0029_bus_actor_labels.sql : le data plane affiche un auteur lisible (« Etienne via Claude »).
-- Il lit, pour les auteurs de l'org de l'appelant, le nom de la personne (auth."user") et, pour
-- ceux d'une autre org (partages), seulement le nom du client OAuth adossé à la clé
-- (kerno.oauth_clients.client_name). Privilèges par colonne : rien d'autre que ce qui est affiché
-- (ni image, ni vérification d'e-mail, ni secret ou URI de redirection du client). Sur Serverless
-- SQL (sans rôles Kerno), rien à faire : l'accès passe par les permissions IAM de la base.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'GRANT SELECT (id, name, email) ON auth."user" TO kerno_bus';
    EXECUTE 'GRANT SELECT (client_id, client_name) ON kerno.oauth_clients TO kerno_bus';
  END IF;
END $$;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'REVOKE SELECT (id, name, email) ON auth."user" FROM kerno_bus';
    EXECUTE 'REVOKE SELECT (client_id, client_name) ON kerno.oauth_clients FROM kerno_bus';
  END IF;
END $$;
