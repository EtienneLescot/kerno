-- @include time
-- meter_roll.lua = lib/time.lua + corps
-- KEYS: 1=P m:st
-- ARGV: 1=roll_id (instant planifié, ex. '20261125T1415')
-- Retour : {'OK'|'EXISTS', 'bs|start_ms|end_ms|bytes_now|peak'}
local field = 'pend:' .. ARGV[1]
local prev = redis.call('HGET', KEYS[1], field)
if prev then return {'EXISTS', prev} end               -- roulement déjà fait : idempotent
local now = now_ms()
local s = redis.call('HMGET', KEYS[1], 'b', 'ts', 'bs', 'r0', 'pk')
local b  = tonumber(s[1]) or 0
local ts = tonumber(s[2]) or now
local bs = (tonumber(s[3]) or 0) + b * (now - ts) / 1000
local r0 = tonumber(s[4]) or now
local pk = tonumber(s[5]) or b
local rec = string.format('%.3f|%d|%d|%d|%d', bs, r0, now, b, pk)
redis.call('HSET', KEYS[1], field, rec, 'bs', 0, 'ts', now, 'r0', now, 'pk', b)
return {'OK', rec}
