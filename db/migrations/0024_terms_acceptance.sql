-- migrate:up
-- 0024_terms_acceptance.sql : preuve de la conclusion du contrat (CGU, article 1). À la création d'un
-- espace, la personne déclare agir pour les besoins de son activité professionnelle et accepte les
-- conditions générales et le DPA ; on garde la version acceptée, la date et son auteur pour la durée
-- de vie de l'espace (l'entrée « org.create » du journal d'audit porte aussi la version). Pas de clé
-- étrangère sur l'auteur : la preuve doit survivre à la suppression de son compte. Les espaces créés
-- avant cette migration restent à NULL.
ALTER TABLE kerno.orgs
  ADD COLUMN terms_version     text CHECK (terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  ADD COLUMN terms_accepted_at timestamptz,
  ADD COLUMN terms_accepted_by uuid,
  ADD CONSTRAINT orgs_terms_complete CHECK (
    (terms_version IS NULL AND terms_accepted_at IS NULL AND terms_accepted_by IS NULL)
    OR (terms_version IS NOT NULL AND terms_accepted_at IS NOT NULL AND terms_accepted_by IS NOT NULL)
  );

-- migrate:down
ALTER TABLE kerno.orgs
  DROP CONSTRAINT IF EXISTS orgs_terms_complete,
  DROP COLUMN IF EXISTS terms_accepted_by,
  DROP COLUMN IF EXISTS terms_accepted_at,
  DROP COLUMN IF EXISTS terms_version;
