-- @include time meter
-- admit.lua = lib/time.lua + lib/meter.lua + corps
-- KEYS: 1=P rl:o 2=P rl:k:<key_id> 3=P cfg 4=P aclv 5=P capx 6=P m:ops:<YYYYMM> 7=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=cost 2=class ('r'|'w'|'d'|'x') 3=key_rps ('' = défaut) 4=key_burst ('' = défaut)
--       5=meter_here ('1'|'0') 6=month_end_unix
-- Retour : {'OK', remaining_org, remaining_key, aclv} | {'NO_CONFIG'} | {'RATE_LIMITED', retry_after_ms, scope}
--        | {'SPEND_CAP_REACHED', reason} | {'PAYMENT_REQUIRED'} | {'ORG_SUSPENDED'}
local c = redis.call('HMGET', KEYS[3], 'rps', 'burst', 'krps', 'kburst', 'st')
if not c[1] then return {'NO_CONFIG'} end              -- le data plane charge la config puis rejoue
local st, cls = c[5], ARGV[2]
if st == 'deleting' then return {'ORG_SUSPENDED'} end
if st == 'suspended' and cls ~= 'x' then return {'ORG_SUSPENDED'} end      -- l'export reste possible
if st == 'restricted' and cls == 'w' then return {'PAYMENT_REQUIRED'} end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])  -- µs
local cost = tonumber(ARGV[1])

local function gcra(key, rate, burst)
  local T = 1000000 / rate                              -- intervalle d'émission (µs)
  local tat = tonumber(redis.call('GET', key)) or now
  if tat < now then tat = now end
  local ntat = tat + T * cost
  local allow_at = ntat - burst * T
  if allow_at > now then return false, math.ceil((allow_at - now) / 1000), ntat, T, burst end
  return true, 0, ntat, T, burst
end

local ok_o, ra_o, nt_o, T_o, b_o = gcra(KEYS[1], tonumber(c[1]), tonumber(c[2]))
local ok_k, ra_k, nt_k, T_k, b_k = gcra(KEYS[2], tonumber(ARGV[3]) or tonumber(c[3]),
                                                  tonumber(ARGV[4]) or tonumber(c[4]))
if not ok_o then return {'RATE_LIMITED', ra_o, 'org'} end
if not ok_k then return {'RATE_LIMITED', ra_k, 'key'} end

if ARGV[5] == '1' and (cls == 'r' or cls == 'w') then
  local r, why = meter_ops(KEYS[3], KEYS[5], KEYS[6], KEYS[7], cost, tonumber(ARGV[6]))
  if r ~= 'OK' then return {r, why or ''} end
end

-- Les seaux ne sont engagés qu'une fois toutes les vérifications passées
redis.call('SET', KEYS[1], string.format('%d', nt_o), 'PX', math.ceil((nt_o - now) / 1000) + 1000)
redis.call('SET', KEYS[2], string.format('%d', nt_k), 'PX', math.ceil((nt_k - now) / 1000) + 1000)

local rem_o = math.floor((now + b_o * T_o - nt_o) / T_o)
local rem_k = math.floor((now + b_k * T_k - nt_k) / T_k)
return {'OK', rem_o, rem_k, tonumber(redis.call('GET', KEYS[4]) or '0')}
