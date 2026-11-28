-- @include time meter
-- meter_ops.lua = lib/time.lua + lib/meter.lua + appel (SPEC §2.2.3)
-- Comptage autonome : complément de bus_assemble, list/assemble imputés à l'org propriétaire.
-- KEYS: 1=P cfg 2=P capx 3=P m:ops:<YYYYMM> 4=P m:ops:h:<YYYYMMDDHH>
-- ARGV: 1=cost 2=month_end_unix
local r, why = meter_ops(KEYS[1], KEYS[2], KEYS[3], KEYS[4], tonumber(ARGV[1]), tonumber(ARGV[2]))
return {r, why or ''}
