-- @include time meter
-- read.lua = lib/time.lua + lib/meter.lua + corps (instantané cohérent : état + claim + historique en 1 RTT)
-- KEYS: 1=P t:<path> 2=P e:<path> 3=P l:<path> 4=P aclv 5=P cfg 6=P capx 7=P m:ops:<YYYYMM> 8=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=history_limit 2=expected_aclv 3=meter_owner ('0'|'1') 4=month_end_unix
local aclv = redis.call('GET', KEYS[4]) or '0'
if aclv ~= ARGV[2] then return {'STALE_ACL', aclv} end
if ARGV[3] == '1' then
  local r, why = meter_ops(KEYS[5], KEYS[6], KEYS[7], KEYS[8], 1, tonumber(ARGV[4]))
  if r ~= 'OK' then return {r, why or ''} end
end
local now = now_ms()
local h = redis.call('HMGET', KEYS[1], 'v', 'c', 'ct', 'sz', 'ca', 'ua', 'ub', 'uo', 'ex')
local v = tonumber(h[1]) or 0
local ex = tonumber(h[9]) or 0
local live = v > 0 and (ex == 0 or ex > now)
if v > 0 and not live then return {'NOT_FOUND'} end      -- expiré : invisible

local lock = {}
local raw = redis.call('GET', KEYS[3])
if raw then
  local o = cjson.decode(raw)                             -- le jeton n'est jamais renvoyé
  lock = {o.h, o.ho, o.at, o.ex}
end
local evs = {}
local n = tonumber(ARGV[1])
if n > 0 then evs = redis.call('XREVRANGE', KEYS[2], '+', '-', 'COUNT', n) end
if not live then
  if #evs == 0 and not raw then return {'NOT_FOUND'} end
  return {'OK', 0, false, lock, evs}                      -- topic « journal seul » ou claim sans état
end
return {'OK', v, {h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9]}, lock, evs}
