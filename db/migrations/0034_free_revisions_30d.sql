-- migrate:up
-- 0034_free_revisions_30d.sql : fenêtre d'annulation de 30 jours pour tous (décision d'Etienne, 29/11/2026).
-- Les versions antérieures d'un topic (memory_history, memory_restore) sont gardées 30 jours sur l'offre
-- gratuite, comme sur l'offre à l'usage. Les comptes gratuits existants passent de 7 à 30 jours ; le
-- reflet de configuration du stockage chaud PostgreSQL (kv_hash, champ rrd) est mis à jour aussi, pour
-- que le persisteur l'applique sans attendre une resynchronisation. Les révisions déjà écrites gardent
-- leur échéance ; les suivantes sont conservées 30 jours.
UPDATE kerno.billing_configs SET revision_retention_days = 30
 WHERE mode = 'free' AND revision_retention_days < 30;

UPDATE kerno.kv_hash h SET v = '30'
  FROM kerno.billing_configs b
 WHERE b.mode = 'free' AND h.k = 'kn:{' || b.org_id || '}:cfg' AND h.f = 'rrd' AND h.v::integer < 30;

-- migrate:down
SELECT 1;
