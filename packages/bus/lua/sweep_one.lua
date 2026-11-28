-- @include time meter
-- sweep_one.lua = lib/time.lua + lib/meter.lua + corps (appelé par le balayeur pour chaque chemin échu)
-- KEYS: 1=P t:<path> 2=P e:<path> 3=P l:<path> 4=P idx 5=P exp 6=P m:st 7=P ob
-- ARGV: 1=path
local now = now_ms()
local h = redis.call('HMGET', KEYS[1], 'v', 'sz', 'ex', 'eb')
local v = tonumber(h[1]) or 0
local ex = tonumber(h[3]) or 0
if v == 0 then                                   -- déjà disparu (expiration native) : dérive à réconcilier
  redis.call('ZREM', KEYS[5], ARGV[1]); redis.call('ZREM', KEYS[4], ARGV[1]); redis.call('DEL', KEYS[2])
  redis.call('XADD', KEYS[7], '*', 'op', 'expire', 'p', ARGV[1], 'v', 0, 'drift', 1, 'at', now)
  return {'GONE'}
end
if ex == 0 then redis.call('ZREM', KEYS[5], ARGV[1]); return {'SKIP'} end         -- rendu persistant
if ex > now then redis.call('ZADD', KEYS[5], ex, ARGV[1]); return {'SKIP'} end   -- TTL prolongé
redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
meter_bytes(KEYS[6], -((tonumber(h[2]) or 0) + (tonumber(h[4]) or 0)), now)
redis.call('ZREM', KEYS[4], ARGV[1]); redis.call('ZREM', KEYS[5], ARGV[1])
redis.call('XADD', KEYS[7], '*', 'op', 'expire', 'p', ARGV[1], 'v', v, 'at', now)
return {'OK', v}
