-- migrate:up
-- 0028_share_invite_email.sql : partage par e-mail depuis un agent (memory_share) : le lien
-- d'acceptation part à cette adresse ; elle s'affiche dans la liste des partages envoyés.
ALTER TABLE kerno.shares ADD COLUMN invite_email citext
  CHECK (invite_email IS NULL OR (length(invite_email) <= 254 AND target_kind = 'token'));

-- migrate:down
ALTER TABLE kerno.shares DROP COLUMN IF EXISTS invite_email;
