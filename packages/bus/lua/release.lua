-- @include time
-- release.lua = lib/time.lua + corps (gratuit, jamais compté)
-- KEYS: 1=P l:<path> 2=P ob 3=P aclv
-- ARGV: 1=path 2=actor 3=actor_org 4=presented_token 5=override ('0'|'1') 6=request_id 7=expected_aclv
local aclv = redis.call('GET', KEYS[3]) or '0'
if aclv ~= ARGV[7] then return {'STALE_ACL', aclv} end
local raw = redis.call('GET', KEYS[1])
if not raw then return {'NOT_CLAIMED'} end
local o = cjson.decode(raw)
if o.tok ~= ARGV[4] and ARGV[5] ~= '1' then
  return {'CLAIMED', o.h, o.ho, redis.call('PTTL', KEYS[1])}
end
redis.call('DEL', KEYS[1])
redis.call('XADD', KEYS[2], '*', 'op', 'release', 'p', ARGV[1], 'by', ARGV[2], 'bo', ARGV[3],
           'forced', ARGV[5], 'at', now_ms(), 'rid', ARGV[6])
return {'OK'}
