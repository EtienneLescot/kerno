-- lib/meter.lua
-- Compte `cost` opérations sur le compte facturé et applique le plafond de dépenses.
-- kcfg = P cfg, kcapx = P capx, kmon = P m:ops:<YYYYMM>, khour = P m:ops:h:<YYYYMMDDHH>
-- month_end = timestamp Unix (s) de la fin du mois UTC, calculé par l'application.
-- Retour : 'OK' | 'NO_CONFIG' | 'SPEND_CAP_REACHED', raison
local function meter_ops(kcfg, kcapx, kmon, khour, cost, month_end)
  local c = redis.call('HMGET', kcfg, 'mode', 'fops', 'pop', 'cap', 'capm', 'stc')
  if not c[1] then return 'NO_CONFIG' end
  local flag = redis.call('GET', kcapx)
  if flag then return 'SPEND_CAP_REACHED', flag end                 -- drapeau posé : refus immédiat
  local after = tonumber(redis.call('GET', kmon) or '0') + cost
  local free_ops = tonumber(c[2])
  if c[1] == 'free' then
    if after > free_ops then
      redis.call('SET', kcapx, 'free_tier', 'EXAT', month_end)
      return 'SPEND_CAP_REACHED', 'free_tier'
    end
  elseif c[4] and c[4] ~= '' and c[5] == 'hard' then
    local billable = after - free_ops
    if billable < 0 then billable = 0 end
    local spend = billable * tonumber(c[3]) / 1000000 + tonumber(c[6] or '0')   -- centimes
    if spend > tonumber(c[4]) then
      redis.call('SET', kcapx, 'cap', 'EXAT', month_end)
      return 'SPEND_CAP_REACHED', 'cap'
    end
  end
  if redis.call('INCRBY', kmon, cost) == cost then redis.call('EXPIRE', kmon, 3456000) end   -- 40 j
  if redis.call('INCRBY', khour, cost) == cost then redis.call('EXPIRE', khour, 691200) end  -- 8 j
  return 'OK'
end

-- Intégrale exacte des octets stockés (octets·secondes), mise à jour à chaque variation.
-- kst = P m:st ; delta en octets (signé) ; now en ms.
local function meter_bytes(kst, delta, now)
  if delta == 0 then return end
  local s = redis.call('HMGET', kst, 'b', 'ts', 'bs', 'pk', 'r0')
  local b  = tonumber(s[1]) or 0
  local ts = tonumber(s[2]) or now
  local bs = tonumber(s[3]) or 0
  local nb = b + delta
  if nb < 0 then nb = 0 end                       -- garde ; la réconciliation signale la dérive
  local pk = tonumber(s[4]) or b
  if nb > pk then pk = nb end
  redis.call('HSET', kst, 'b', nb, 'ts', now, 'pk', pk,
             'bs', string.format('%.3f', bs + b * (now - ts) / 1000))
  if not s[5] then redis.call('HSET', kst, 'r0', now) end
end

-- Vérifie qu'une augmentation de stockage est permise. Retourne nil si OK, sinon un tableau d'erreur.
local function storage_check(kst, kcfg, delta)
  if delta <= 0 then return nil end
  local b = tonumber(redis.call('HGET', kst, 'b') or '0')
  local m = redis.call('HMGET', kcfg, 'smax', 'mode')
  if b + delta <= tonumber(m[1]) then return nil end
  if m[2] == 'free' then return {'SPEND_CAP_REACHED', 'free_tier_storage'} end
  return {'QUOTA_EXCEEDED', 'storage_ceiling', b, tonumber(m[1])}
end
