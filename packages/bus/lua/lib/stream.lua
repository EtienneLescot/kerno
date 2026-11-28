-- lib/stream.lua
-- Ajoute une entrée au journal du topic avec élagage EXACT à `maxlen`, en décomptant les
-- octets d'append évincés (champ 'd') du stockage facturé. kt = P t:<path>, ke = P e:<path>.
-- dlen = octets facturés de la nouvelle entrée (0 pour un événement 'write').
local function stream_add(kt, ke, kst, maxlen, fields, dlen, now)
  local freed, n, guard = 0, redis.call('XLEN', ke), 0
  while n >= maxlen and guard < 100 do               -- 1 itération en régime nominal
    local old = redis.call('XRANGE', ke, '-', '+', 'COUNT', 1)
    local f = old[1][2]
    for i = 1, #f, 2 do
      if f[i] == 'd' then freed = freed + string.len(f[i + 1]) end
    end
    redis.call('XDEL', ke, old[1][1])
    n = n - 1; guard = guard + 1
  end
  local id = redis.call('XADD', ke, '*', unpack(fields))
  local delta = dlen - freed
  if delta ~= 0 then
    redis.call('HINCRBY', kt, 'eb', delta)
    meter_bytes(kst, delta, now)
  end
  return id
end
