-- Barème par défaut (valeurs indicatives, SPEC §1.4). Idempotent.
INSERT INTO kerno.pricing_catalog (id, currency, free_ops_per_month, free_storage_mib_hours,
  free_storage_bytes_hard, price_per_op_ucents, price_per_mib_hour_ucents, is_default)
VALUES ('payg-eur-2026-11', 'eur', 25000, 72000, 104857600,
        2000,    -- 0,02 € / 1 000 opérations = 0,002 centime / op = 2 000 µ¢
        14,      -- ≈ 0,10 € / Go-mois : 10 c / (1024 Mio × 720 h) = 0,00001356 c = 13,56 µ¢ / Mio·h, arrondi à 14 µ¢ (0,103 € / Go-mois)
        true)
ON CONFLICT (id) DO NOTHING;
