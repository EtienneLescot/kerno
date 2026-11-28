-- migrate:up
-- 0027_pending_share_scopes.sql : l'org invitée voit, avant d'accepter, ce que le partage proposé
-- lui ouvrira (motifs et droits). Elle n'en voit rien d'autre : seuls les partages en attente qui
-- lui sont adressés, et jamais les grants de l'org propriétaire hors de ces partages.
CREATE FUNCTION kerno.pending_share_scopes(p_share uuid)
RETURNS TABLE (pattern text, perms integer, effect text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = kerno, pg_temp AS $$
#variable_conflict use_column
DECLARE prev text := kerno.definer_enter();
BEGIN
  RETURN QUERY
  SELECT g.pattern::text, g.perms::integer, g.effect::text
    FROM kerno.grants g
   WHERE g.grantee_share_id = p_share AND g.revoked_at IS NULL
     AND EXISTS (SELECT 1 FROM kerno.shares_pending_for_current_org() p WHERE p.id = p_share)
   ORDER BY g.pattern;
  PERFORM kerno.definer_exit(prev);
END $$;
REVOKE ALL ON FUNCTION kerno.pending_share_scopes(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kerno.pending_share_scopes(uuid) TO kerno_control;

-- migrate:down
DROP FUNCTION IF EXISTS kerno.pending_share_scopes(uuid);
