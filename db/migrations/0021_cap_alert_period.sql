-- migrate:up
-- 0021_cap_alert_period.sql : période (YYYYMM) pour laquelle l'alerte-plafond Stripe est armée.
-- Une alerte « one_time » ne se déclenche qu'une fois dans sa vie : le worker la réarme à chaque
-- nouvelle période, et un déclenchement d'une alerte d'une période passée n'a plus d'effet.
ALTER TABLE kerno.billing_configs ADD COLUMN stripe_cap_alert_period char(6)
  CHECK (stripe_cap_alert_period ~ '^[0-9]{6}$');

-- migrate:down
ALTER TABLE kerno.billing_configs DROP COLUMN IF EXISTS stripe_cap_alert_period;
