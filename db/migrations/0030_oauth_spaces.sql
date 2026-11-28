-- migrate:up
-- 0030_oauth_spaces.sql : un connecteur OAuth accède à tous les espaces dont l'utilisateur est
-- membre. L'espace choisi au consentement reste l'espace par défaut (oauth_grants.org_id /
-- api_key_id) ; chaque autre espace reçoit sa propre clé API ordinaire (propriétaire : l'utilisateur,
-- mêmes scopes), si bien que chaque opération s'exécute avec le principal d'un seul espace (RLS,
-- droits effectifs, débit, audit et facturation de l'espace visé).
--
-- Une ligne par espace de l'autorisation, y compris l'espace par défaut. Quitter un espace supprime
-- la clé (FK api_keys → auth.member) et donc la ligne : l'espace sera rajouté s'il est rejoint de
-- nouveau. Une clé révoquée dans la console garde sa ligne : l'espace n'est pas recréé au
-- rafraîchissement suivant (l'utilisateur l'a retiré).
--
-- Table hors RLS, comme les autres tables OAuth (0023) : le point de jeton n'a pas d'org courante.
CREATE TABLE kerno.oauth_grant_spaces (
  grant_id            uuid NOT NULL REFERENCES kerno.oauth_grants(id) ON DELETE CASCADE,
  org_id              uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  api_key_id          uuid NOT NULL REFERENCES kerno.api_keys(id) ON DELETE CASCADE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (grant_id, org_id)
);
CREATE INDEX oauth_grant_spaces_key_idx ON kerno.oauth_grant_spaces(api_key_id);

-- Autorisations existantes : leur espace unique devient l'espace par défaut.
INSERT INTO kerno.oauth_grant_spaces (grant_id, org_id, api_key_id)
SELECT id, org_id, api_key_id FROM kerno.oauth_grants WHERE api_key_id IS NOT NULL
ON CONFLICT DO NOTHING;

GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.oauth_grant_spaces TO kerno_control;
GRANT SELECT ON kerno.oauth_grant_spaces TO kerno_bus;

-- migrate:down
DROP TABLE IF EXISTS kerno.oauth_grant_spaces;
