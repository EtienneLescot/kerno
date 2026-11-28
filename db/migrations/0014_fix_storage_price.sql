-- migrate:up
-- 0014_fix_storage_price.sql : le barème par défaut fixait le Mio·heure à 13 563 µ¢ (≈ 100 € le Go-mois,
-- erreur d'un facteur 1 000). 0,10 € / Go-mois = 10 c / 737 280 Mio·h = 13,56 µ¢ → 14 µ¢ (0,103 €).
-- Corrige uniquement la ligne livrée par le seed, et seulement tant qu'aucun prix Stripe n'y est rattaché
-- (un prix Stripe existant doit être remplacé par un nouveau barème, pas modifié en place).
UPDATE kerno.pricing_catalog
   SET price_per_mib_hour_ucents = 14
 WHERE id = 'payg-eur-2026-11' AND price_per_mib_hour_ucents = 13563 AND stripe_price_storage_id IS NULL;

-- migrate:down
SELECT 1;
