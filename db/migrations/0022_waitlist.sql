-- migrate:up
-- 0022_waitlist.sql : liste d'attente de l'accès anticipé (KERNO_ALLOWED_EMAILS non vide).
-- Une adresse par personne, sans autre donnée ; purgée 12 mois après l'inscription (au fil des
-- inscriptions, voir apps/control/src/auth.ts) et supprimée à l'ouverture ou sur demande.
CREATE TABLE auth.waitlist (
  email       citext PRIMARY KEY CHECK (length(email) <= 254),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- migrate:down
DROP TABLE IF EXISTS auth.waitlist;
