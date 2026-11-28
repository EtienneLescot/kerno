-- migrate:up
-- 0032_oauth_private_key_jwt.sql : clients CIMD authentifiés par assertion signée (RFC 7523,
-- « private_key_jwt »). Le document de métadonnées de ChatGPT déclare cette méthode, avec ses clés
-- publiques à l'adresse jwks_uri. Les clés sont lues à la demande (rien de secret n'est stocké).
-- public_ok : le document accepte aussi 'none' (token_endpoint_auth_methods_supported) ; sans
-- assertion, le client est alors traité en client public (PKCE obligatoire, redirections déclarées).
ALTER TABLE kerno.oauth_clients DROP CONSTRAINT oauth_clients_auth_method_check;
ALTER TABLE kerno.oauth_clients DROP CONSTRAINT oauth_clients_check;
ALTER TABLE kerno.oauth_clients
  ADD COLUMN jwks_uri text CHECK (length(jwks_uri) <= 2048),
  ADD COLUMN public_ok boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT oauth_clients_auth_method_check
    CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt')),
  ADD CONSTRAINT oauth_clients_check
    CHECK ((auth_method IN ('client_secret_post', 'client_secret_basic')) = (secret_hash IS NOT NULL)),
  ADD CONSTRAINT oauth_clients_jwks_check
    CHECK ((auth_method = 'private_key_jwt') = (jwks_uri IS NOT NULL));

-- migrate:down
DELETE FROM kerno.oauth_clients WHERE auth_method = 'private_key_jwt';
ALTER TABLE kerno.oauth_clients DROP CONSTRAINT oauth_clients_jwks_check;
ALTER TABLE kerno.oauth_clients DROP CONSTRAINT oauth_clients_check;
ALTER TABLE kerno.oauth_clients DROP CONSTRAINT oauth_clients_auth_method_check;
ALTER TABLE kerno.oauth_clients DROP COLUMN public_ok, DROP COLUMN jwks_uri;
ALTER TABLE kerno.oauth_clients
  ADD CONSTRAINT oauth_clients_auth_method_check
    CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  ADD CONSTRAINT oauth_clients_check CHECK ((auth_method = 'none') = (secret_hash IS NULL));
