-- migrate:up
-- 0033_consumers.sql : ouverture aux particuliers (CGU, articles 1 et 7 bis). À la création d'un espace,
-- la personne indique si elle agit pour les besoins de son activité professionnelle (« business ») ou
-- non (« consumer », régime du code de la consommation : droit de rétractation, médiation). Les espaces
-- créés avant cette migration avec acceptation des conditions l'avaient fait en se déclarant
-- professionnels ; les plus anciens restent à NULL (régime professionnel, comme avant).
-- Facturation : date d'activation de l'offre à l'usage (point de départ du délai de rétractation de
-- ce nouvel engagement payant) et date de la demande expresse d'exécution immédiate (article
-- L. 221-25 du code de la consommation), recueillie par la console avant le paiement.
ALTER TABLE kerno.orgs
  ADD COLUMN customer_kind text CHECK (customer_kind IN ('consumer', 'business'));
UPDATE kerno.orgs SET customer_kind = 'business' WHERE terms_version IS NOT NULL;

ALTER TABLE kerno.billing_configs
  ADD COLUMN payg_started_at    timestamptz,
  ADD COLUMN immediate_start_at timestamptz;

-- migrate:down
ALTER TABLE kerno.billing_configs
  DROP COLUMN IF EXISTS immediate_start_at,
  DROP COLUMN IF EXISTS payg_started_at;
ALTER TABLE kerno.orgs DROP COLUMN IF EXISTS customer_kind;
