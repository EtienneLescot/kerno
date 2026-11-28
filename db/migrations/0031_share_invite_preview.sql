-- migrate:up
-- 0031_share_invite_preview.sql : la page d'acceptation d'un lien de partage (/accept#mbs_…) montre,
-- avant toute connexion, qui partage quoi : nom de la personne et de son espace, chemins proposés et
-- niveau d'accès, échéances, mot de l'expéditeur. Rien d'autre (aucun contenu) et seulement pour un
-- lien encore acceptable : quiconque détient le jeton (personnel, 43 caractères aléatoires) peut de
-- toute façon l'accepter et voir ces informations.
CREATE FUNCTION kerno.share_invite_preview(p_hash bytea)
RETURNS TABLE (sender text, org_name text, org_slug text, label text, message text,
               invite_expires_at timestamptz, access_expires_at timestamptz,
               patterns text[], perms integer[])
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = kerno, auth, pg_temp AS $$
#variable_conflict use_column
DECLARE prev text := kerno.definer_enter();
BEGIN
  RETURN QUERY
  SELECT COALESCE(NULLIF(u.name, ''), u.email::text), o.name, o.slug::text, s.label, s.message,
         s.invite_expires_at, s.access_expires_at,
         ARRAY(SELECT g.pattern::text FROM kerno.grants g
                WHERE g.grantee_share_id = s.id AND g.revoked_at IS NULL AND g.effect = 'allow'
                ORDER BY g.pattern),
         ARRAY(SELECT g.perms::integer FROM kerno.grants g
                WHERE g.grantee_share_id = s.id AND g.revoked_at IS NULL AND g.effect = 'allow'
                ORDER BY g.pattern)
    FROM kerno.shares s
    JOIN auth.organization o ON o.id = s.grantor_org_id
    LEFT JOIN auth."user" u ON u.id = s.created_by
   WHERE s.token_hash = p_hash AND s.target_kind = 'token'
     AND s.status = 'pending' AND s.invite_expires_at > now();
  PERFORM kerno.definer_exit(prev);
END $$;
REVOKE ALL ON FUNCTION kerno.share_invite_preview(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kerno.share_invite_preview(bytea) TO kerno_control;

-- migrate:down
DROP FUNCTION IF EXISTS kerno.share_invite_preview(bytea);
