-- @include time meter stream
-- write.lua = lib/time.lua + lib/meter.lua + lib/stream.lua + corps
-- KEYS: 1=P t:<path> 2=P e:<path> 3=P l:<path> 4=P idx 5=P exp 6=P seq 7=P ob 8=P m:st 9=P ro
--       10=P aclv 11=P cfg 12=P capx 13=P m:ops:<YYYYMM> 14=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=path 2=content 3=content_type 4=expected_version ('' | '-1' | n) 5=ttl_ms ('0' = persistant)
--       6=actor 7=actor_org 8=claim_token ('' = aucun) 9=override_claim ('0'|'1') 10=max_topic_bytes
--       11=history_maxlen 12=outbox_max 13=request_id 14=grace_ms 15=content_sha256 (hex)
--       16=expected_aclv 17=meter_owner ('0'|'1') 18=month_end_unix
local now = now_ms()

if redis.call('EXISTS', KEYS[9]) == 1 then return {'READ_ONLY'} end
local aclv = redis.call('GET', KEYS[10]) or '0'
if aclv ~= ARGV[16] then return {'STALE_ACL', aclv} end
if redis.call('XLEN', KEYS[7]) >= tonumber(ARGV[12]) then return {'UNAVAILABLE', 'outbox_backlog'} end
if ARGV[17] == '1' then                                  -- accès partenaire imputé au propriétaire
  local r, why = meter_ops(KEYS[11], KEYS[12], KEYS[13], KEYS[14], 1, tonumber(ARGV[18]))
  if r ~= 'OK' then return {r, why or ''} end
end

local cur = redis.call('HMGET', KEYS[1], 'v', 'sz', 'ex', 'c', 'ct', 'ua', 'ub', 'uo', 'eb')
local curv  = tonumber(cur[1]) or 0
local cursz = tonumber(cur[2]) or 0
local curex = tonumber(cur[3]) or 0
local cureb = tonumber(cur[9]) or 0
local expired = curv > 0 and curex > 0 and curex <= now
local live    = curv > 0 and not expired
local effv    = live and curv or 0

-- 1) Claim actif détenu par un autre : refus, sauf jeton correspondant ou override (admin)
local lraw = redis.call('GET', KEYS[3])
if lraw then
  local l = cjson.decode(lraw)
  if l.tok ~= ARGV[8] and ARGV[9] ~= '1' then
    return {'CLAIMED', l.h, l.ho, redis.call('PTTL', KEYS[3])}
  end
end

-- 2) Compare-And-Swap ('-1' = org en require_cas sans expected_version : création uniquement)
if ARGV[4] == '-1' then
  if effv ~= 0 then return {'CAS_REQUIRED', effv} end
elseif ARGV[4] ~= '' and tonumber(ARGV[4]) ~= effv then
  if live then
    return {'VERSION_CONFLICT', effv, cur[4], cur[5], cur[6], cur[7], cur[8]}
  end
  return {'VERSION_CONFLICT', 0}
end

-- 3) Taille et stockage (toujours imputé à l'org propriétaire)
local newsz = string.len(ARGV[2])
if newsz > tonumber(ARGV[10]) then return {'PAYLOAD_TOO_LARGE', newsz, tonumber(ARGV[10])} end
local stale = expired and (cursz + cureb) or 0          -- restes d'un topic expiré non balayé
local delta = newsz - (live and cursz or 0) - stale
local err = storage_check(KEYS[8], KEYS[11], delta)
if err then return err end

-- 4) Application
if expired then
  redis.call('DEL', KEYS[2])
  redis.call('HSET', KEYS[1], 'eb', 0)
  redis.call('XADD', KEYS[7], '*', 'op', 'expire', 'p', ARGV[1], 'v', curv, 'at', now, 'rid', ARGV[13])
end
local v = redis.call('INCR', KEYS[6])
local ttl = tonumber(ARGV[5])
local ex = 0
if ttl > 0 then ex = now + ttl end

redis.call('HSET', KEYS[1], 'v', v, 'c', ARGV[2], 'ct', ARGV[3], 'sz', newsz,
           'ua', now, 'ub', ARGV[6], 'uo', ARGV[7], 'ex', ex)
if not live then redis.call('HSET', KEYS[1], 'ca', now) end
meter_bytes(KEYS[8], delta, now)
redis.call('ZADD', KEYS[4], 0, ARGV[1])

stream_add(KEYS[1], KEYS[2], KEYS[8], tonumber(ARGV[11]),
           {'k', 'write', 'v', v, 'by', ARGV[6], 'bo', ARGV[7], 'rid', ARGV[13]}, 0, now)

if ex > 0 then
  redis.call('ZADD', KEYS[5], ex, ARGV[1])
  redis.call('PEXPIREAT', KEYS[1], ex + tonumber(ARGV[14]))
  redis.call('PEXPIREAT', KEYS[2], ex + tonumber(ARGV[14]))
else
  redis.call('ZREM', KEYS[5], ARGV[1])
  redis.call('PERSIST', KEYS[1])
  redis.call('PERSIST', KEYS[2])
end

redis.call('XADD', KEYS[7], '*',
           'op', 'write', 'p', ARGV[1], 'v', v, 'pv', effv, 'by', ARGV[6], 'bo', ARGV[7],
           'ct', ARGV[3], 'c', ARGV[2], 'h', ARGV[15], 'sz', newsz, 'ex', ex, 'at', now,
           'rid', ARGV[13])
return {'OK', v, effv, now, ex}
