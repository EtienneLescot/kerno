-- migrate:up
-- 0011_control.sql : compléments M3 (Better Auth 1.7.20, acceptation des partages sous RLS)

-- Better Auth 1.7 (plugin organization, équipes) : compteur de membres et clé d'appartenance
-- (écarts relevés par getMigrations, M3-CA-01).
ALTER TABLE auth.team ADD COLUMN member_count integer NOT NULL DEFAULT 0;
ALTER TABLE auth.team_member ADD COLUMN membership_key text UNIQUE;

-- Partages en attente sans org réceptrice (cibles domaine ou jeton) : la politique share_parties
-- ne les montre qu'à l'émettrice. Ces fonctions SECURITY DEFINER exposent à l'org réceptrice
-- le strict nécessaire pour accepter, refuser ou résilier, avec toutes les vérifications ici.

-- Recherche par empreinte de jeton fédéré (sans révéler autre chose que l'id et l'émettrice).
CREATE FUNCTION kerno.share_by_token(p_hash bytea)
RETURNS TABLE (id uuid, grantor_org_id uuid, status kerno.share_status, invite_expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
  SELECT s.id, s.grantor_org_id, s.status, s.invite_expires_at
    FROM kerno.shares s WHERE s.token_hash = p_hash AND s.target_kind = 'token'
$$;

-- Partages en attente adressés aux domaines vérifiés de l'org courante.
CREATE FUNCTION kerno.shares_pending_for_current_org()
RETURNS TABLE (id uuid, grantor_org_id uuid, target_kind text, target_domain citext, label text,
               message text, invite_expires_at timestamptz, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
  SELECT s.id, s.grantor_org_id, s.target_kind, s.target_domain, s.label, s.message, s.invite_expires_at, s.created_at
    FROM kerno.shares s
   WHERE s.status = 'pending' AND s.invite_expires_at > now()
     AND s.grantor_org_id <> kerno.current_org()
     AND ((s.target_kind = 'org' AND s.grantee_org_id = kerno.current_org())
       OR (s.target_kind = 'domain' AND s.target_domain IN
             (SELECT d.domain FROM kerno.org_domains d
               WHERE d.org_id = kerno.current_org() AND d.verified_at IS NOT NULL)))
$$;

-- Acceptation par l'org courante (réceptrice). p_token_hash requis pour un share 'token'.
-- Retourne l'émettrice ; lève une exception si le share n'est pas acceptable par cette org.
CREATE FUNCTION kerno.accept_share(p_share uuid, p_token_hash bytea, p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
DECLARE s kerno.shares; me uuid := kerno.current_org();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'no current org' USING ERRCODE = 'insufficient_privilege'; END IF;
  SELECT * INTO s FROM kerno.shares WHERE id = p_share FOR UPDATE;
  IF NOT FOUND OR s.status <> 'pending' OR s.invite_expires_at <= now() OR s.grantor_org_id = me THEN
    RAISE EXCEPTION 'share not acceptable' USING ERRCODE = 'no_data_found';
  END IF;
  IF s.target_kind = 'org' AND s.grantee_org_id IS DISTINCT FROM me THEN
    RAISE EXCEPTION 'share not acceptable' USING ERRCODE = 'no_data_found';
  ELSIF s.target_kind = 'domain' AND NOT EXISTS (
          SELECT 1 FROM kerno.org_domains d
           WHERE d.org_id = me AND d.domain = s.target_domain AND d.verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'domain not verified' USING ERRCODE = 'no_data_found';
  ELSIF s.target_kind = 'token' AND (p_token_hash IS NULL OR s.token_hash IS DISTINCT FROM p_token_hash) THEN
    RAISE EXCEPTION 'share not acceptable' USING ERRCODE = 'no_data_found';
  END IF;
  UPDATE kerno.shares
     SET status = 'active', grantee_org_id = me, accepted_by = p_user, accepted_at = now()
   WHERE id = p_share;   -- jeton à usage unique : le share n'est plus 'pending'
  RETURN s.grantor_org_id;
END $$;

-- Refus (réceptrice, share en attente) ou résiliation (réceptrice, share actif).
CREATE FUNCTION kerno.end_share_as_grantee(p_share uuid, p_user uuid, p_decline boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
DECLARE s kerno.shares; me uuid := kerno.current_org();
BEGIN
  SELECT * INTO s FROM kerno.shares WHERE id = p_share FOR UPDATE;
  IF NOT FOUND OR s.grantor_org_id = me THEN
    RAISE EXCEPTION 'share not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_decline THEN
    IF s.status <> 'pending' OR NOT (s.grantee_org_id = me OR (s.target_kind = 'domain' AND EXISTS (
         SELECT 1 FROM kerno.org_domains d WHERE d.org_id = me AND d.domain = s.target_domain AND d.verified_at IS NOT NULL))) THEN
      RAISE EXCEPTION 'share not found' USING ERRCODE = 'no_data_found';
    END IF;
    UPDATE kerno.shares SET status = 'declined', ended_by = p_user, ended_by_org_id = me, ended_at = now(),
                            grantee_org_id = COALESCE(grantee_org_id, me)
     WHERE id = p_share;
  ELSE
    IF s.status <> 'active' OR s.grantee_org_id IS DISTINCT FROM me THEN
      RAISE EXCEPTION 'share not found' USING ERRCODE = 'no_data_found';
    END IF;
    UPDATE kerno.shares SET status = 'revoked', ended_by = p_user, ended_by_org_id = me, ended_at = now()
     WHERE id = p_share;
  END IF;
  RETURN s.grantor_org_id;
END $$;

REVOKE ALL ON FUNCTION kerno.share_by_token(bytea), kerno.shares_pending_for_current_org(),
  kerno.accept_share(uuid, bytea, uuid), kerno.end_share_as_grantee(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kerno.share_by_token(bytea), kerno.shares_pending_for_current_org(),
  kerno.accept_share(uuid, bytea, uuid), kerno.end_share_as_grantee(uuid, uuid, boolean) TO kerno_control;

-- Le control plane lit les orgs partenaires (slug, statut) pour les listes de partages.
CREATE FUNCTION kerno.org_public(p_id uuid)
RETURNS TABLE (id uuid, slug text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = kerno, auth, pg_temp AS $$
  SELECT o.id, o.slug::text, o.name FROM auth.organization o WHERE o.id = p_id
$$;
REVOKE ALL ON FUNCTION kerno.org_public(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kerno.org_public(uuid) TO kerno_control;

-- Le data plane résout les équipes d'un utilisateur dans l'org de la clé.
GRANT SELECT ON auth.team TO kerno_bus;

-- Le worker expire les clés, grants et shares (bump aclv via valkey_sync_outbox).
GRANT UPDATE (revoked_at, revoked_by) ON kerno.grants TO kerno_worker;
GRANT SELECT, DELETE ON auth.invitation TO kerno_worker;
GRANT UPDATE (status) ON auth.invitation TO kerno_worker;
GRANT SELECT ON auth.organization TO kerno_worker;

-- migrate:down
REVOKE SELECT ON auth.team FROM kerno_bus;
REVOKE SELECT ON auth.organization FROM kerno_worker;
REVOKE UPDATE (status) ON auth.invitation FROM kerno_worker;
REVOKE SELECT, DELETE ON auth.invitation FROM kerno_worker;
REVOKE UPDATE (revoked_at, revoked_by) ON kerno.grants FROM kerno_worker;
DROP FUNCTION IF EXISTS kerno.org_public(uuid);
DROP FUNCTION IF EXISTS kerno.end_share_as_grantee(uuid, uuid, boolean);
DROP FUNCTION IF EXISTS kerno.accept_share(uuid, bytea, uuid);
DROP FUNCTION IF EXISTS kerno.shares_pending_for_current_org();
DROP FUNCTION IF EXISTS kerno.share_by_token(bytea);
ALTER TABLE auth.team_member DROP COLUMN IF EXISTS membership_key;
ALTER TABLE auth.team DROP COLUMN IF EXISTS member_count;
