-- @include time meter
-- delete.lua = lib/time.lua + lib/meter.lua + corps (droit à l'oubli ; gratuit)
-- KEYS: 1=P t:<path> 2=P e:<path> 3=P l:<path> 4=P idx 5=P exp 6=P m:st 7=P ob 8=P ro 9=P aclv
-- ARGV: 1=path 2=expected_version ('' = inconditionnelle) 3=actor 4=actor_org 5=claim_token
--       6=override ('0'|'1') 7=request_id 8=expected_aclv
if redis.call('EXISTS', KEYS[8]) == 1 then return {'READ_ONLY'} end
local aclv = redis.call('GET', KEYS[9]) or '0'
if aclv ~= ARGV[8] then return {'STALE_ACL', aclv} end
local now = now_ms()
local h = redis.call('HMGET', KEYS[1], 'v', 'sz', 'ex', 'eb')
local v = tonumber(h[1]) or 0
local ex = tonumber(h[3]) or 0
local live = v > 0 and (ex == 0 or ex > now)
local has_stream = redis.call('EXISTS', KEYS[2]) == 1
if not live and not has_stream then return {'NOT_FOUND'} end
local raw = redis.call('GET', KEYS[3])
if raw then
  local o = cjson.decode(raw)
  if o.tok ~= ARGV[5] and ARGV[6] ~= '1' then return {'CLAIMED', o.h, o.ho, redis.call('PTTL', KEYS[3])} end
end
local effv = live and v or 0
if ARGV[2] ~= '' and tonumber(ARGV[2]) ~= effv then return {'VERSION_CONFLICT', effv} end
redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
meter_bytes(KEYS[6], -((tonumber(h[2]) or 0) + (tonumber(h[4]) or 0)), now)
redis.call('ZREM', KEYS[4], ARGV[1])
redis.call('ZREM', KEYS[5], ARGV[1])
redis.call('XADD', KEYS[7], '*', 'op', 'delete', 'p', ARGV[1], 'v', v, 'by', ARGV[3], 'bo', ARGV[4], 'at', now, 'rid', ARGV[7])
return {'OK', effv}
