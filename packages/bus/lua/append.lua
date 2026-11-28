-- @include time meter stream
-- append.lua = lib/time.lua + lib/meter.lua + lib/stream.lua + corps
-- KEYS: 1=P t:<path> 2=P e:<path> 3=P idx 4=P ob 5=P ro 6=P aclv 7=P idem:<h> 8=P m:st 9=P exp
--       10=P cfg 11=P capx 12=P m:ops:<YYYYMM> 13=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=path 2=entry 3=actor 4=actor_org 5=max_entry_bytes 6=history_maxlen 7=request_id
--       8=outbox_max 9=entry_sha256 10=grace_ms 11=expected_aclv 12=idempotency ('0'|'1')
--       13=meter_owner ('0'|'1') 14=month_end_unix
local now = now_ms()
if redis.call('EXISTS', KEYS[5]) == 1 then return {'READ_ONLY'} end
local aclv = redis.call('GET', KEYS[6]) or '0'
if aclv ~= ARGV[11] then return {'STALE_ACL', aclv} end
if ARGV[12] == '1' then
  local prev = redis.call('GET', KEYS[7])
  if prev then return {'OK', prev, 'replayed'} end   -- rejeu idempotent : pas de double comptage côté propriétaire
end
if redis.call('XLEN', KEYS[4]) >= tonumber(ARGV[8]) then return {'UNAVAILABLE', 'outbox_backlog'} end
if ARGV[13] == '1' then
  local r, why = meter_ops(KEYS[10], KEYS[11], KEYS[12], KEYS[13], 1, tonumber(ARGV[14]))
  if r ~= 'OK' then return {r, why or ''} end
end
local dlen = string.len(ARGV[2])
if dlen > tonumber(ARGV[5]) then return {'PAYLOAD_TOO_LARGE', dlen, tonumber(ARGV[5])} end

-- Topic expiré logiquement mais pas encore balayé : on l'expire ici (événement et stockage compris)
local h = redis.call('HMGET', KEYS[1], 'v', 'sz', 'ex', 'eb')
local ex = tonumber(h[3]) or 0
if tonumber(h[1]) and ex > 0 and ex <= now then
  redis.call('DEL', KEYS[1], KEYS[2])
  meter_bytes(KEYS[8], -((tonumber(h[2]) or 0) + (tonumber(h[4]) or 0)), now)
  redis.call('ZREM', KEYS[9], ARGV[1])
  redis.call('XADD', KEYS[4], '*', 'op', 'expire', 'p', ARGV[1], 'v', h[1], 'at', now, 'rid', ARGV[7])
  ex = 0
end

local err = storage_check(KEYS[8], KEYS[10], dlen)      -- borne haute (l'éviction éventuelle n'est pas déduite)
if err then return err end

local id = stream_add(KEYS[1], KEYS[2], KEYS[8], tonumber(ARGV[6]),
                      {'k', 'append', 'by', ARGV[3], 'bo', ARGV[4], 'd', ARGV[2], 'rid', ARGV[7]},
                      dlen, now)
if ex > 0 then redis.call('PEXPIREAT', KEYS[2], ex + tonumber(ARGV[10])) end
redis.call('ZADD', KEYS[3], 0, ARGV[1])
redis.call('XADD', KEYS[4], '*', 'op', 'append', 'p', ARGV[1], 'id', id, 'd', ARGV[2],
           'h', ARGV[9], 'by', ARGV[3], 'bo', ARGV[4], 'at', now, 'rid', ARGV[7])
if ARGV[12] == '1' then redis.call('SET', KEYS[7], id, 'EX', 86400) end
return {'OK', id}
