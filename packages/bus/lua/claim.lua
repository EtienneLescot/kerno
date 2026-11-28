-- @include time meter
-- claim.lua = lib/time.lua + lib/meter.lua + corps
-- KEYS: 1=P l:<path> 2=P ob 3=P ro 4=P aclv 5=P idx 6=P cfg 7=P capx 8=P m:ops:<YYYYMM> 9=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=path 2=actor 3=actor_org 4=ttl_ms 5=new_token (128 bits, généré par l'app)
--       6=presented_token ('' = aucun) 7=request_id 8=outbox_max 9=expected_aclv
--       10=meter_owner ('0'|'1') 11=month_end_unix
local now = now_ms()
if redis.call('EXISTS', KEYS[3]) == 1 then return {'READ_ONLY'} end
local aclv = redis.call('GET', KEYS[4]) or '0'
if aclv ~= ARGV[9] then return {'STALE_ACL', aclv} end
if redis.call('XLEN', KEYS[2]) >= tonumber(ARGV[8]) then return {'UNAVAILABLE', 'outbox_backlog'} end
if ARGV[10] == '1' then
  local r, why = meter_ops(KEYS[6], KEYS[7], KEYS[8], KEYS[9], 1, tonumber(ARGV[11]))
  if r ~= 'OK' then return {r, why or ''} end
end

local ttl = tonumber(ARGV[4])
local raw = redis.call('GET', KEYS[1])
if raw then
  local o = cjson.decode(raw)
  if o.tok ~= ARGV[6] then
    return {'CLAIMED', o.h, o.ho, redis.call('PTTL', KEYS[1])}
  end
  o.ex = now + ttl                                     -- renouvellement par le détenteur du jeton
  redis.call('SET', KEYS[1], cjson.encode(o), 'XX', 'PX', ttl)
  redis.call('XADD', KEYS[2], '*', 'op', 'claim_renew', 'p', ARGV[1], 'by', ARGV[2], 'bo', ARGV[3],
             'ex', o.ex, 'at', now, 'rid', ARGV[7])
  return {'RENEWED', o.tok, o.ex}
end

local o = {tok = ARGV[5], h = ARGV[2], ho = ARGV[3], at = now, ex = now + ttl}
redis.call('SET', KEYS[1], cjson.encode(o), 'NX', 'PX', ttl)   -- bail NX + expiration
redis.call('ZADD', KEYS[5], 0, ARGV[1])
redis.call('XADD', KEYS[2], '*', 'op', 'claim', 'p', ARGV[1], 'by', ARGV[2], 'bo', ARGV[3],
           'ex', o.ex, 'at', now, 'rid', ARGV[7])
return {'ACQUIRED', o.tok, o.ex}
