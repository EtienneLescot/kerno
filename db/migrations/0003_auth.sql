-- migrate:up
-- 0003_auth.sql
CREATE TABLE auth."user" (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  email           citext NOT NULL UNIQUE,
  email_verified  boolean NOT NULL DEFAULT false,
  image           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth.session (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  token                   text NOT NULL UNIQUE,
  expires_at              timestamptz NOT NULL,
  ip_address              text,
  user_agent              text,
  active_organization_id  uuid,
  active_team_id          uuid,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_user_idx ON auth.session(user_id);
CREATE INDEX session_expires_idx ON auth.session(expires_at);

CREATE TABLE auth.account (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                   uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  account_id                text NOT NULL,
  provider_id               text NOT NULL,
  access_token              text,
  refresh_token             text,
  id_token                  text,
  access_token_expires_at   timestamptz,
  refresh_token_expires_at  timestamptz,
  scope                     text,
  password                  text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, account_id)
);
CREATE INDEX account_user_idx ON auth.account(user_id);

CREATE TABLE auth.verification (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier  text NOT NULL,
  value       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_identifier_idx ON auth.verification(identifier);

CREATE TABLE auth.organization (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{2,39}$'),
  logo        text,
  metadata    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Le slug sert à l'adressage inter-orgs (@slug/...) : il est immuable en v1.
CREATE FUNCTION auth.forbid_slug_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.slug IS DISTINCT FROM OLD.slug THEN
    RAISE EXCEPTION 'organization slug is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organization_slug_immutable BEFORE UPDATE ON auth.organization
  FOR EACH ROW EXECUTE FUNCTION auth.forbid_slug_change();

CREATE TABLE auth.member (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES auth.organization(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('owner','admin','member')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX member_user_idx ON auth.member(user_id);
-- Toute org garde au moins un owner : vérifié par le control plane et par le trigger ci-dessous.
CREATE FUNCTION auth.keep_one_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'DELETE' OR NEW.role <> 'owner') AND OLD.role = 'owner'
     AND NOT EXISTS (SELECT 1 FROM auth.member
                     WHERE organization_id = OLD.organization_id
                       AND role = 'owner' AND id <> OLD.id)
     AND EXISTS (SELECT 1 FROM auth.organization WHERE id = OLD.organization_id) THEN
    RAISE EXCEPTION 'organization must keep at least one owner' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER member_keep_owner BEFORE UPDATE OR DELETE ON auth.member
  FOR EACH ROW EXECUTE FUNCTION auth.keep_one_owner();

CREATE TABLE auth.team (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  organization_id  uuid NOT NULL REFERENCES auth.organization(id) ON DELETE CASCADE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz,
  UNIQUE (organization_id, name),
  UNIQUE (id, organization_id)          -- cible des FK composites (même org)
);

CREATE TABLE auth.team_member (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id     uuid NOT NULL REFERENCES auth.team(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, user_id)
);

CREATE TABLE auth.invitation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES auth.organization(id) ON DELETE CASCADE,
  email            citext NOT NULL,
  role             text NOT NULL CHECK (role IN ('admin','member')),
  team_id          uuid REFERENCES auth.team(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','accepted','rejected','canceled')),
  expires_at       timestamptz NOT NULL,
  inviter_id       uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invitation_pending_uniq ON auth.invitation(organization_id, email)
  WHERE status = 'pending';

-- migrate:down
DROP TABLE IF EXISTS auth.invitation, auth.team_member, auth.team, auth.member, auth.organization, auth.verification, auth.account, auth.session, auth."user" CASCADE;
DROP FUNCTION IF EXISTS auth.keep_one_owner();
DROP FUNCTION IF EXISTS auth.forbid_slug_change();
