-- migrate:up
-- 0002_base.sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- digest() pour la chaîne d'audit

CREATE SCHEMA IF NOT EXISTS auth  AUTHORIZATION kerno_migrator;
CREATE SCHEMA IF NOT EXISTS kerno AUTHORIZATION kerno_migrator;

-- Org courante de la transaction (positionnée par l'application : SET LOCAL kerno.org_id = '...')
CREATE FUNCTION kerno.current_org() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('kerno.org_id', true), '')::uuid
$$;

CREATE FUNCTION kerno.is_valid_topic(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p ~ '^[a-z0-9][a-z0-9._-]{0,63}(/[a-z0-9][a-z0-9._-]{0,63}){0,7}$'
     AND octet_length(p) <= 255
     AND split_part(p, '/', 1) <> '_kerno'
$$;

CREATE FUNCTION kerno.is_valid_pattern(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p ~ '^(\*|(@[a-z][a-z0-9-]{2,39}/)?(\*|[a-z0-9][a-z0-9._-]{0,63}(/[a-z0-9][a-z0-9._-]{0,63}){0,7}(/\*)?))$'
     AND octet_length(p) <= 300
$$;

CREATE FUNCTION kerno.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- migrate:down
DROP FUNCTION IF EXISTS kerno.touch_updated_at();
DROP FUNCTION IF EXISTS kerno.is_valid_pattern(text);
DROP FUNCTION IF EXISTS kerno.is_valid_topic(text);
DROP FUNCTION IF EXISTS kerno.current_org();
DROP SCHEMA IF EXISTS kerno CASCADE;
DROP SCHEMA IF EXISTS auth CASCADE;
