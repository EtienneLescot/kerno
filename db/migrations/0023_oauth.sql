-- migrate:up
-- 0023_oauth.sql : serveur d'autorisation OAuth 2.1 pour les clients MCP (connecteurs Claude,
-- ChatGPT, Codex, Cursor…). Chaque autorisation accordée est adossée à une clé API ordinaire
-- (propriétaire : l'utilisateur, scopes choisis au consentement) : droits, débit, audit,
-- facturation et révocation passent par le chemin des clés. Les jetons ne sont stockés que hachés
-- (SHA-256 d'un secret de 256 bits).
--
-- Tables hors RLS : le point de jeton n'a pas d'org courante (le code d'autorisation la porte).
-- Seuls le control plane (lecture/écriture) et le data plane (lecture des jetons d'accès) y accèdent.

-- Clients : enregistrés dynamiquement (RFC 7591, client_id 'mcp_…') ou par document de métadonnées
-- (CIMD : client_id = URL https du document, mis en cache ici).
CREATE TABLE kerno.oauth_clients (
  client_id           text PRIMARY KEY CHECK (length(client_id) BETWEEN 1 AND 2048),
  kind                text NOT NULL CHECK (kind IN ('dcr', 'cimd')),
  client_name         text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 200),
  client_uri          text CHECK (length(client_uri) <= 2048),
  redirect_uris       text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  -- 'none' (client public, PKCE) ou 'client_secret_post' / 'client_secret_basic'.
  auth_method         text NOT NULL CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  secret_hash         bytea CHECK (octet_length(secret_hash) = 32),
  fetched_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((auth_method = 'none') = (secret_hash IS NULL))
);

-- Demandes d'autorisation en attente de consentement (10 min).
CREATE TABLE kerno.oauth_requests (
  id                  text PRIMARY KEY CHECK (length(id) BETWEEN 20 AND 64),
  client_id           text NOT NULL REFERENCES kerno.oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri        text NOT NULL,
  state               text CHECK (length(state) <= 2048),
  code_challenge      text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  resource            text NOT NULL,
  scope               text,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Autorisation accordée : une par consentement, adossée à une clé API.
CREATE TABLE kerno.oauth_grants (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id           text NOT NULL REFERENCES kerno.oauth_clients(client_id) ON DELETE CASCADE,
  user_id             uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  org_id              uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  -- Posée à l'échange du code (la clé n'existe qu'une fois le client authentifié par PKCE).
  api_key_id          uuid REFERENCES kerno.api_keys(id) ON DELETE CASCADE,
  scopes              jsonb NOT NULL,
  resource            text NOT NULL,
  code_hash           bytea UNIQUE CHECK (octet_length(code_hash) = 32),
  code_challenge      text NOT NULL,
  redirect_uri        text NOT NULL,
  code_expires_at     timestamptz NOT NULL,
  code_used_at        timestamptz,
  revoked_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_grants_key_idx ON kerno.oauth_grants(api_key_id);

-- Jetons : une ligne par paire émise ; le rafraîchissement consomme la ligne (rotation) et sa
-- réutilisation révoque toute l'autorisation (détection de vol, OAuth 2.1 §4.3.1).
CREATE TABLE kerno.oauth_tokens (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id            uuid NOT NULL REFERENCES kerno.oauth_grants(id) ON DELETE CASCADE,
  access_hash         bytea NOT NULL UNIQUE CHECK (octet_length(access_hash) = 32),
  access_expires_at   timestamptz NOT NULL,
  refresh_hash        bytea NOT NULL UNIQUE CHECK (octet_length(refresh_hash) = 32),
  refresh_expires_at  timestamptz NOT NULL,
  rotated_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_grant_idx ON kerno.oauth_tokens(grant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.oauth_clients, kerno.oauth_requests, kerno.oauth_grants,
  kerno.oauth_tokens TO kerno_control;
GRANT SELECT ON kerno.oauth_tokens, kerno.oauth_grants TO kerno_bus;
GRANT SELECT, DELETE ON kerno.oauth_requests, kerno.oauth_tokens TO kerno_worker;

-- migrate:down
DROP TABLE IF EXISTS kerno.oauth_tokens, kerno.oauth_grants, kerno.oauth_requests, kerno.oauth_clients;
