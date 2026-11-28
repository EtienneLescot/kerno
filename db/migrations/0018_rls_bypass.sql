-- migrate:up
-- 0018_rls_bypass.sql : cloisonnement sans rôles PostgreSQL (Serverless SQL).
-- Avec rôles (PostgreSQL classique), kerno_bus/worker/retention ont BYPASSRLS et rien ne change.
-- Sans rôles (DB_ROLE_MODE=setting), l'utilisateur de connexion est un compte de service de
-- confiance (comme les rôles BYPASSRLS) ; le control plane et le support se restreignent en
-- positionnant kerno.role = kerno_control | kerno_readonly pour la transaction : la RLS par org
-- s'applique alors. Les fonctions SECURITY DEFINER repassent en kerno_definer le temps de leur
-- exécution. Un utilisateur qui est réellement kerno_control ou kerno_readonly reste soumis à la RLS.

CREATE FUNCTION kerno.rls_bypass() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(current_setting('kerno.role', true), '') NOT IN ('kerno_control', 'kerno_readonly')
     AND current_user NOT IN ('kerno_control', 'kerno_readonly')
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_accounts','api_keys','grants','org_domains','topics',
                           'topic_revisions','topic_events','audit_log','billing_configs',
                           'usage_rollups','usage_periods','billing_alerts','org_seq_floor',
                           'orgs','api_key_scopes','shares'] LOOP
    EXECUTE format($p$CREATE POLICY service_bypass ON kerno.%I
                      USING (kerno.rls_bypass()) WITH CHECK (kerno.rls_bypass())$p$, t);
  END LOOP;
END $$;

-- Équivalent des refus de GRANT pour les tables internes au data plane : en mode `setting`,
-- le control plane et le support reçoivent la même erreur 42501 qu'en mode rôles.
CREATE FUNCTION kerno.deny_roles(VARIADIC p_roles text[]) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF COALESCE(current_setting('kerno.role', true), '') = ANY (p_roles) THEN
    RAISE EXCEPTION 'permission denied for this table' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN true;
END $$;
CREATE POLICY internal_only ON kerno.org_seq_floor AS RESTRICTIVE
  USING (kerno.deny_roles('kerno_control', 'kerno_readonly'))
  WITH CHECK (kerno.deny_roles('kerno_control', 'kerno_readonly'));

-- Les fonctions SECURITY DEFINER lisent au-delà de l'org courante : sans BYPASSRLS du
-- propriétaire, elles prennent kerno.role = kerno_definer le temps de leur exécution, puis
-- restaurent la valeur de l'appelant (une erreur annule de toute façon la (sous-)transaction,
-- et avec elle ce réglage local).
CREATE FUNCTION kerno.definer_enter() RETURNS text LANGUAGE plpgsql AS $$
DECLARE prev text := COALESCE(current_setting('kerno.role', true), '');
BEGIN
  PERFORM set_config('kerno.role', 'kerno_definer', true);
  RETURN prev;
END $$;
CREATE FUNCTION kerno.definer_exit(prev text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('kerno.role', prev, true)
$$;
REVOKE ALL ON FUNCTION kerno.definer_enter(), kerno.definer_exit(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION kerno.share_by_token(p_hash bytea)
RETURNS TABLE (id uuid, grantor_org_id uuid, status kerno.share_status, invite_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
#variable_conflict use_column
DECLARE prev text := kerno.definer_enter();
BEGIN
  RETURN QUERY
  SELECT s.id, s.grantor_org_id, s.status, s.invite_expires_at
    FROM kerno.shares s WHERE s.token_hash = p_hash AND s.target_kind = 'token';
  PERFORM kerno.definer_exit(prev);
END $$;

CREATE OR REPLACE FUNCTION kerno.shares_pending_for_current_org()
RETURNS TABLE (id uuid, grantor_org_id uuid, target_kind text, target_domain citext, label text,
               message text, invite_expires_at timestamptz, created_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
#variable_conflict use_column
DECLARE prev text := kerno.definer_enter();
BEGIN
  RETURN QUERY
  SELECT s.id, s.grantor_org_id, s.target_kind, s.target_domain, s.label, s.message, s.invite_expires_at, s.created_at
    FROM kerno.shares s
   WHERE s.status = 'pending' AND s.invite_expires_at > now()
     AND s.grantor_org_id <> kerno.current_org()
     AND ((s.target_kind = 'org' AND s.grantee_org_id = kerno.current_org())
       OR (s.target_kind = 'domain' AND s.target_domain IN
             (SELECT d.domain FROM kerno.org_domains d
               WHERE d.org_id = kerno.current_org() AND d.verified_at IS NOT NULL)));
  PERFORM kerno.definer_exit(prev);
END $$;

CREATE OR REPLACE FUNCTION kerno.accept_share(p_share uuid, p_token_hash bytea, p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
DECLARE s kerno.shares; me uuid := kerno.current_org();
DECLARE prev text := kerno.definer_enter();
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
  PERFORM kerno.definer_exit(prev);
  RETURN s.grantor_org_id;
END $$;

CREATE OR REPLACE FUNCTION kerno.end_share_as_grantee(p_share uuid, p_user uuid, p_decline boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
DECLARE s kerno.shares; me uuid := kerno.current_org();
DECLARE prev text := kerno.definer_enter();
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
  PERFORM kerno.definer_exit(prev);
  RETURN s.grantor_org_id;
END $$;

-- Journal d'audit en ajout seul, même sans GRANT : en mode `setting`, control plane, support,
-- bus et worker ne peuvent ni modifier ni supprimer ; seule la rétention purge et tronque les IP.
-- En mode rôles (kerno.role vide), les privilèges par table s'appliquent comme avant.
CREATE FUNCTION kerno.audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(current_setting('kerno.role', true), '')
       IN ('kerno_control', 'kerno_readonly', 'kerno_bus', 'kerno_worker') THEN
    RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON kerno.audit_log
  FOR EACH ROW EXECUTE FUNCTION kerno.audit_append_only();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON kerno.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION kerno.audit_append_only();

-- migrate:down
DROP TRIGGER IF EXISTS audit_no_truncate ON kerno.audit_log;
DROP TRIGGER IF EXISTS audit_append_only ON kerno.audit_log;
DROP FUNCTION IF EXISTS kerno.audit_append_only();
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_accounts','api_keys','grants','org_domains','topics',
                           'topic_revisions','topic_events','audit_log','billing_configs',
                           'usage_rollups','usage_periods','billing_alerts','org_seq_floor',
                           'orgs','api_key_scopes','shares'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS service_bypass ON kerno.%I', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS internal_only ON kerno.org_seq_floor;
DROP FUNCTION IF EXISTS kerno.deny_roles(text[]);
DROP FUNCTION IF EXISTS kerno.rls_bypass();
-- Les fonctions de partage gardent leur version plpgsql (comportement identique en mode rôles).

