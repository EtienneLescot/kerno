-- migrate:up
-- 0019_checkout_session.sql : dernière session Checkout ouverte par org, expirée avant d'en créer
-- une autre (évite deux abonnements payés en parallèle depuis deux onglets).
ALTER TABLE kerno.billing_configs ADD COLUMN stripe_checkout_session_id text;

-- migrate:down
ALTER TABLE kerno.billing_configs DROP COLUMN IF EXISTS stripe_checkout_session_id;
