-- migrate:up
-- 0016_kv_scripts.sql : portage PL/pgSQL des scripts Lua du bus (packages/bus/lua), à l'identique :
-- mêmes KEYS, mêmes ARGV, mêmes réponses (nombres Lua tronqués en entiers, false → null, un nil Lua
-- au milieu d'un tableau le tronque). Les tests du bus tournent contre les deux implémentations.
-- Point d'entrée : kerno.kv_script(nom, keys, argv), qui verrouille l'emplacement {org} d'abord.

-- Coupe un tableau au premier null (sémantique des tableaux Lua renvoyés à Valkey).
CREATE FUNCTION kerno.kv_trunc(a jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_agg(e ORDER BY i), '[]'::jsonb) FROM jsonb_array_elements(a) WITH ORDINALITY AS t(e, i)
   WHERE i < COALESCE((SELECT min(j) FROM jsonb_array_elements(a) WITH ORDINALITY AS u(x, j) WHERE x = 'null'::jsonb), 1e9)
$$;

CREATE FUNCTION kerno.kv_int(x numeric) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x IS NULL THEN 'null'::jsonb ELSE to_jsonb(trunc(x)::bigint) END
$$;

-- ------------------------------------------------------------------ lib/meter.lua
-- Retour : {'OK'} | {'NO_CONFIG'} | {'SPEND_CAP_REACHED', raison}
CREATE FUNCTION kerno.kvs_meter_ops(kcfg text, kcapx text, kmon text, khour text, cost numeric, month_end bigint)
RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE c text[]; flag text; after numeric; free_ops numeric; billable numeric; spend numeric;
BEGIN
  c := kerno.kv_hmget(kcfg, ARRAY['mode','fops','pop','cap','capm','stc']);
  IF c[1] IS NULL THEN RETURN ARRAY['NO_CONFIG']; END IF;
  flag := kerno.kv_get(kcapx);
  IF flag IS NOT NULL THEN RETURN ARRAY['SPEND_CAP_REACHED', flag]; END IF;
  after := COALESCE(kerno.kv_get(kmon), '0')::numeric + cost;
  free_ops := c[2]::numeric;
  IF c[1] = 'free' THEN
    IF after > free_ops THEN
      PERFORM kerno.kv_set(kcapx, 'free_tier', month_end * 1000);
      RETURN ARRAY['SPEND_CAP_REACHED', 'free_tier'];
    END IF;
  ELSIF c[4] IS NOT NULL AND c[4] <> '' AND c[5] = 'hard' THEN
    billable := greatest(after - free_ops, 0);
    spend := billable * c[3]::numeric / 1000000 + COALESCE(c[6], '0')::numeric;
    IF spend > c[4]::numeric THEN
      PERFORM kerno.kv_set(kcapx, 'cap', month_end * 1000);
      RETURN ARRAY['SPEND_CAP_REACHED', 'cap'];
    END IF;
  END IF;
  IF kerno.kv_incrby(kmon, cost::bigint) = cost THEN PERFORM kerno.kv_expire_at(kmon, kerno.kv_now() + 3456000000); END IF;
  IF kerno.kv_incrby(khour, cost::bigint) = cost THEN PERFORM kerno.kv_expire_at(khour, kerno.kv_now() + 691200000); END IF;
  RETURN ARRAY['OK'];
END $$;

-- Intégrale exacte des octets stockés (octets·secondes).
CREATE FUNCTION kerno.kvs_meter_bytes(kst text, delta numeric, nw bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s text[]; b numeric; ts numeric; bs numeric; nb numeric; pk numeric;
BEGIN
  IF delta = 0 THEN RETURN; END IF;
  s := kerno.kv_hmget(kst, ARRAY['b','ts','bs','pk','r0']);
  b := COALESCE(s[1]::numeric, 0);
  ts := COALESCE(s[2]::numeric, nw);
  bs := COALESCE(s[3]::numeric, 0);
  nb := greatest(b + delta, 0);
  pk := COALESCE(s[4]::numeric, b);
  IF nb > pk THEN pk := nb; END IF;
  PERFORM kerno.kv_hset(kst, ARRAY['b', nb::text, 'ts', nw::text, 'pk', pk::text,
                                   'bs', round(bs + b * (nw - ts) / 1000, 3)::text]);
  IF s[5] IS NULL THEN PERFORM kerno.kv_hset(kst, ARRAY['r0', nw::text]); END IF;
END $$;

-- NULL si l'augmentation de stockage est permise, sinon la réponse d'erreur.
CREATE FUNCTION kerno.kvs_storage_check(kst text, kcfg text, delta numeric) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE b numeric; m text[];
BEGIN
  IF delta <= 0 THEN RETURN NULL; END IF;
  b := COALESCE(kerno.kv_hget(kst, 'b'), '0')::numeric;
  m := kerno.kv_hmget(kcfg, ARRAY['smax','mode']);
  IF b + delta <= m[1]::numeric THEN RETURN NULL; END IF;
  IF m[2] = 'free' THEN RETURN jsonb_build_array('SPEND_CAP_REACHED', 'free_tier_storage'); END IF;
  RETURN jsonb_build_array('QUOTA_EXCEEDED', 'storage_ceiling', kerno.kv_int(b), kerno.kv_int(m[1]::numeric));
END $$;

-- ------------------------------------------------------------------ lib/stream.lua
CREATE FUNCTION kerno.kvs_stream_add(kt text, ke text, kst text, maxlen bigint, fields text[], dlen bigint, nw bigint)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE freed bigint := 0; n bigint := kerno.kv_xlen(ke); guard integer := 0; o record; i integer; id text; delta bigint;
BEGIN
  WHILE n >= maxlen AND guard < 100 LOOP
    SELECT ms, seq, kerno.kv_stream.fields AS f INTO o FROM kerno.kv_stream WHERE k = ke ORDER BY ms, seq LIMIT 1;
    EXIT WHEN NOT FOUND;
    i := 1;
    WHILE i < array_length(o.f, 1) LOOP
      IF o.f[i] = 'd' THEN freed := freed + octet_length(o.f[i + 1]); END IF;
      i := i + 2;
    END LOOP;
    DELETE FROM kerno.kv_stream WHERE k = ke AND ms = o.ms AND seq = o.seq;
    n := n - 1; guard := guard + 1;
  END LOOP;
  id := kerno.kv_xadd(ke, fields);
  delta := dlen - freed;
  IF delta <> 0 THEN
    PERFORM kerno.kv_hincrby(kt, 'eb', delta);
    PERFORM kerno.kvs_meter_bytes(kst, delta, nw);
  END IF;
  RETURN id;
END $$;

CREATE FUNCTION kerno.kvs_claimed(kl text, raw text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT kerno.kv_trunc(jsonb_build_array('CLAIMED', (raw::jsonb)->>'h', (raw::jsonb)->>'ho', kerno.kv_pttl(kl)))
$$;

-- ------------------------------------------------------------------ admit.lua
CREATE FUNCTION kerno.kvs_admit(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c text[]; st text; cls text := a[2]; nw numeric; cost numeric := a[1]::numeric;
  r_o numeric; b_o numeric; r_k numeric; b_k numeric; T_o numeric; T_k numeric;
  tat numeric; nt_o numeric; nt_k numeric; allow numeric; m text[];
BEGIN
  c := kerno.kv_hmget(k[3], ARRAY['rps','burst','krps','kburst','st']);
  IF c[1] IS NULL THEN RETURN '["NO_CONFIG"]'; END IF;
  st := c[5];
  IF st = 'deleting' THEN RETURN '["ORG_SUSPENDED"]'; END IF;
  IF st = 'suspended' AND cls <> 'x' THEN RETURN '["ORG_SUSPENDED"]'; END IF;
  IF st = 'restricted' AND cls = 'w' THEN RETURN '["PAYMENT_REQUIRED"]'; END IF;
  nw := floor(extract(epoch FROM clock_timestamp()) * 1000000);      -- µs

  r_o := c[1]::numeric; b_o := c[2]::numeric;
  r_k := COALESCE(NULLIF(a[3], '')::numeric, c[3]::numeric);
  b_k := COALESCE(NULLIF(a[4], '')::numeric, c[4]::numeric);
  T_o := 1000000 / r_o; T_k := 1000000 / r_k;

  tat := greatest(COALESCE(kerno.kv_get(k[1])::numeric, nw), nw);
  nt_o := tat + T_o * cost;
  allow := nt_o - b_o * T_o;
  IF allow > nw THEN RETURN jsonb_build_array('RATE_LIMITED', kerno.kv_int(ceil((allow - nw) / 1000)), 'org'); END IF;
  tat := greatest(COALESCE(kerno.kv_get(k[2])::numeric, nw), nw);
  nt_k := tat + T_k * cost;
  allow := nt_k - b_k * T_k;
  IF allow > nw THEN RETURN jsonb_build_array('RATE_LIMITED', kerno.kv_int(ceil((allow - nw) / 1000)), 'key'); END IF;

  IF a[5] = '1' AND (cls = 'r' OR cls = 'w') THEN
    m := kerno.kvs_meter_ops(k[3], k[5], k[6], k[7], cost, a[6]::bigint);
    IF m[1] <> 'OK' THEN RETURN jsonb_build_array(m[1], COALESCE(m[2], '')); END IF;
  END IF;

  PERFORM kerno.kv_set(k[1], trunc(nt_o)::text, (kerno.kv_now() + ceil((nt_o - nw) / 1000) + 1000)::bigint);
  PERFORM kerno.kv_set(k[2], trunc(nt_k)::text, (kerno.kv_now() + ceil((nt_k - nw) / 1000) + 1000)::bigint);
  RETURN jsonb_build_array('OK',
    kerno.kv_int(floor((nw + b_o * T_o - nt_o) / T_o)),
    kerno.kv_int(floor((nw + b_k * T_k - nt_k) / T_k)),
    kerno.kv_int(COALESCE(kerno.kv_get(k[4]), '0')::numeric));
END $$;

-- ------------------------------------------------------------------ write.lua
CREATE FUNCTION kerno.kvs_write(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); aclv text; m text[]; cur text[]; curv numeric; cursz numeric; curex numeric;
  cureb numeric; expired boolean; live boolean; effv numeric; lraw text; newsz bigint; stale numeric; delta numeric;
  err jsonb; v bigint; ttl bigint; ex bigint := 0; grace bigint := a[14]::bigint;
BEGIN
  IF kerno.kv_exists(ARRAY[k[9]]) = 1 THEN RETURN '["READ_ONLY"]'; END IF;
  aclv := COALESCE(kerno.kv_get(k[10]), '0');
  IF aclv <> a[16] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  IF kerno.kv_xlen(k[7]) >= a[12]::bigint THEN RETURN '["UNAVAILABLE","outbox_backlog"]'; END IF;
  IF a[17] = '1' THEN
    m := kerno.kvs_meter_ops(k[11], k[12], k[13], k[14], 1, a[18]::bigint);
    IF m[1] <> 'OK' THEN RETURN jsonb_build_array(m[1], COALESCE(m[2], '')); END IF;
  END IF;

  cur := kerno.kv_hmget(k[1], ARRAY['v','sz','ex','c','ct','ua','ub','uo','eb']);
  curv := COALESCE(cur[1]::numeric, 0);
  cursz := COALESCE(cur[2]::numeric, 0);
  curex := COALESCE(cur[3]::numeric, 0);
  cureb := COALESCE(cur[9]::numeric, 0);
  expired := curv > 0 AND curex > 0 AND curex <= nw;
  live := curv > 0 AND NOT expired;
  effv := CASE WHEN live THEN curv ELSE 0 END;

  lraw := kerno.kv_get(k[3]);
  IF lraw IS NOT NULL AND (lraw::jsonb)->>'tok' IS DISTINCT FROM a[8] AND a[9] <> '1' THEN
    RETURN kerno.kvs_claimed(k[3], lraw);
  END IF;

  IF a[4] = '-1' THEN
    IF effv <> 0 THEN RETURN jsonb_build_array('CAS_REQUIRED', kerno.kv_int(effv)); END IF;
  ELSIF a[4] <> '' AND a[4]::numeric <> effv THEN
    IF live THEN
      RETURN kerno.kv_trunc(jsonb_build_array('VERSION_CONFLICT', kerno.kv_int(effv), cur[4], cur[5], cur[6], cur[7], cur[8]));
    END IF;
    RETURN '["VERSION_CONFLICT",0]';
  END IF;

  newsz := octet_length(a[2]);
  IF newsz > a[10]::bigint THEN RETURN jsonb_build_array('PAYLOAD_TOO_LARGE', newsz, a[10]::bigint); END IF;
  stale := CASE WHEN expired THEN cursz + cureb ELSE 0 END;
  delta := newsz - CASE WHEN live THEN cursz ELSE 0 END - stale;
  err := kerno.kvs_storage_check(k[8], k[11], delta);
  IF err IS NOT NULL THEN RETURN err; END IF;

  IF expired THEN
    PERFORM kerno.kv_del(ARRAY[k[2]]);
    PERFORM kerno.kv_hset(k[1], ARRAY['eb', '0']);
    PERFORM kerno.kv_xadd(k[7], ARRAY['op','expire','p',a[1],'v',trunc(curv)::text,'at',nw::text,'rid',a[13]]);
  END IF;
  v := kerno.kv_incrby(k[6], 1);
  ttl := a[5]::bigint;
  IF ttl > 0 THEN ex := nw + ttl; END IF;

  PERFORM kerno.kv_hset(k[1], ARRAY['v', v::text, 'c', a[2], 'ct', a[3], 'sz', newsz::text,
                                    'ua', nw::text, 'ub', a[6], 'uo', a[7], 'ex', ex::text]);
  IF NOT live THEN PERFORM kerno.kv_hset(k[1], ARRAY['ca', nw::text]); END IF;
  PERFORM kerno.kvs_meter_bytes(k[8], delta, nw);
  PERFORM kerno.kv_zadd(k[4], 0, a[1]);

  PERFORM kerno.kvs_stream_add(k[1], k[2], k[8], a[11]::bigint,
    ARRAY['k','write','v',v::text,'by',a[6],'bo',a[7],'rid',a[13]], 0, nw);

  IF ex > 0 THEN
    PERFORM kerno.kv_zadd(k[5], ex, a[1]);
    PERFORM kerno.kv_expire_at(k[1], ex + grace);
    PERFORM kerno.kv_expire_at(k[2], ex + grace);
  ELSE
    PERFORM kerno.kv_zrem(k[5], ARRAY[a[1]]);
    PERFORM kerno.kv_expire_at(k[1], NULL);
    PERFORM kerno.kv_expire_at(k[2], NULL);
  END IF;

  PERFORM kerno.kv_xadd(k[7], ARRAY['op','write','p',a[1],'v',v::text,'pv',trunc(effv)::text,'by',a[6],'bo',a[7],
    'ct',a[3],'c',a[2],'h',a[15],'sz',newsz::text,'ex',ex::text,'at',nw::text,'rid',a[13]]);
  RETURN jsonb_build_array('OK', v, kerno.kv_int(effv), nw, ex);
END $$;

-- ------------------------------------------------------------------ read.lua
CREATE FUNCTION kerno.kvs_read(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE aclv text; m text[]; nw bigint; h text[]; v numeric; ex numeric; live boolean; lck jsonb := '[]';
  raw text; o jsonb; evs jsonb := '[]'; n bigint := a[1]::bigint;
BEGIN
  aclv := COALESCE(kerno.kv_get(k[4]), '0');
  IF aclv <> a[2] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  IF a[3] = '1' THEN
    m := kerno.kvs_meter_ops(k[5], k[6], k[7], k[8], 1, a[4]::bigint);
    IF m[1] <> 'OK' THEN RETURN jsonb_build_array(m[1], COALESCE(m[2], '')); END IF;
  END IF;
  nw := kerno.kv_now();
  h := kerno.kv_hmget(k[1], ARRAY['v','c','ct','sz','ca','ua','ub','uo','ex']);
  v := COALESCE(h[1]::numeric, 0);
  ex := COALESCE(h[9]::numeric, 0);
  live := v > 0 AND (ex = 0 OR ex > nw);
  IF v > 0 AND NOT live THEN RETURN '["NOT_FOUND"]'; END IF;

  raw := kerno.kv_get(k[3]);
  IF raw IS NOT NULL THEN
    o := raw::jsonb;
    lck := kerno.kv_trunc(jsonb_build_array(o->>'h', o->>'ho', kerno.kv_int((o->>'at')::numeric),
                                            kerno.kv_int((o->>'ex')::numeric)));
  END IF;
  IF n > 0 THEN evs := kerno.kv_xrange(k[2], '-', '+', n, true); END IF;
  IF NOT live THEN
    IF jsonb_array_length(evs) = 0 AND raw IS NULL THEN RETURN '["NOT_FOUND"]'; END IF;
    RETURN jsonb_build_array('OK', 0, NULL, lck, evs);
  END IF;
  RETURN jsonb_build_array('OK', kerno.kv_int(v),
    kerno.kv_trunc(jsonb_build_array(h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9])), lck, evs);
END $$;

-- ------------------------------------------------------------------ append.lua
CREATE FUNCTION kerno.kvs_append(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); aclv text; prev text; m text[]; dlen bigint; h text[]; ex numeric;
  err jsonb; id text;
BEGIN
  IF kerno.kv_exists(ARRAY[k[5]]) = 1 THEN RETURN '["READ_ONLY"]'; END IF;
  aclv := COALESCE(kerno.kv_get(k[6]), '0');
  IF aclv <> a[11] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  IF a[12] = '1' THEN
    prev := kerno.kv_get(k[7]);
    IF prev IS NOT NULL THEN RETURN jsonb_build_array('OK', prev, 'replayed'); END IF;
  END IF;
  IF kerno.kv_xlen(k[4]) >= a[8]::bigint THEN RETURN '["UNAVAILABLE","outbox_backlog"]'; END IF;
  IF a[13] = '1' THEN
    m := kerno.kvs_meter_ops(k[10], k[11], k[12], k[13], 1, a[14]::bigint);
    IF m[1] <> 'OK' THEN RETURN jsonb_build_array(m[1], COALESCE(m[2], '')); END IF;
  END IF;
  dlen := octet_length(a[2]);
  IF dlen > a[5]::bigint THEN RETURN jsonb_build_array('PAYLOAD_TOO_LARGE', dlen, a[5]::bigint); END IF;

  h := kerno.kv_hmget(k[1], ARRAY['v','sz','ex','eb']);
  ex := COALESCE(h[3]::numeric, 0);
  IF h[1] IS NOT NULL AND ex > 0 AND ex <= nw THEN
    PERFORM kerno.kv_del(ARRAY[k[1], k[2]]);
    PERFORM kerno.kvs_meter_bytes(k[8], -(COALESCE(h[2]::numeric, 0) + COALESCE(h[4]::numeric, 0)), nw);
    PERFORM kerno.kv_zrem(k[9], ARRAY[a[1]]);
    PERFORM kerno.kv_xadd(k[4], ARRAY['op','expire','p',a[1],'v',h[1],'at',nw::text,'rid',a[7]]);
    ex := 0;
  END IF;

  err := kerno.kvs_storage_check(k[8], k[10], dlen);
  IF err IS NOT NULL THEN RETURN err; END IF;

  id := kerno.kvs_stream_add(k[1], k[2], k[8], a[6]::bigint,
    ARRAY['k','append','by',a[3],'bo',a[4],'d',a[2],'rid',a[7]], dlen, nw);
  IF ex > 0 THEN PERFORM kerno.kv_expire_at(k[2], (ex + a[10]::numeric)::bigint); END IF;
  PERFORM kerno.kv_zadd(k[3], 0, a[1]);
  PERFORM kerno.kv_xadd(k[4], ARRAY['op','append','p',a[1],'id',id,'d',a[2],'h',a[9],'by',a[3],'bo',a[4],
                                    'at',nw::text,'rid',a[7]]);
  IF a[12] = '1' THEN PERFORM kerno.kv_set(k[7], id, nw + 86400000); END IF;
  RETURN jsonb_build_array('OK', id);
END $$;

-- ------------------------------------------------------------------ claim.lua
CREATE FUNCTION kerno.kvs_claim(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); aclv text; m text[]; ttl bigint := a[4]::bigint; raw text; o jsonb;
BEGIN
  IF kerno.kv_exists(ARRAY[k[3]]) = 1 THEN RETURN '["READ_ONLY"]'; END IF;
  aclv := COALESCE(kerno.kv_get(k[4]), '0');
  IF aclv <> a[9] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  IF kerno.kv_xlen(k[2]) >= a[8]::bigint THEN RETURN '["UNAVAILABLE","outbox_backlog"]'; END IF;
  IF a[10] = '1' THEN
    m := kerno.kvs_meter_ops(k[6], k[7], k[8], k[9], 1, a[11]::bigint);
    IF m[1] <> 'OK' THEN RETURN jsonb_build_array(m[1], COALESCE(m[2], '')); END IF;
  END IF;

  raw := kerno.kv_get(k[1]);
  IF raw IS NOT NULL THEN
    o := raw::jsonb;
    IF o->>'tok' IS DISTINCT FROM a[6] THEN RETURN kerno.kvs_claimed(k[1], raw); END IF;
    o := jsonb_set(o, '{ex}', to_jsonb(nw + ttl));
    PERFORM kerno.kv_set(k[1], o::text, nw + ttl, 'XX');
    PERFORM kerno.kv_xadd(k[2], ARRAY['op','claim_renew','p',a[1],'by',a[2],'bo',a[3],'ex',(nw + ttl)::text,
                                      'at',nw::text,'rid',a[7]]);
    RETURN jsonb_build_array('RENEWED', o->>'tok', nw + ttl);
  END IF;

  o := jsonb_build_object('tok', a[5], 'h', a[2], 'ho', a[3], 'at', nw, 'ex', nw + ttl);
  PERFORM kerno.kv_set(k[1], o::text, nw + ttl, 'NX');
  PERFORM kerno.kv_zadd(k[5], 0, a[1]);
  PERFORM kerno.kv_xadd(k[2], ARRAY['op','claim','p',a[1],'by',a[2],'bo',a[3],'ex',(nw + ttl)::text,
                                    'at',nw::text,'rid',a[7]]);
  RETURN jsonb_build_array('ACQUIRED', a[5], nw + ttl);
END $$;

-- ------------------------------------------------------------------ release.lua
CREATE FUNCTION kerno.kvs_release(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE aclv text; raw text;
BEGIN
  aclv := COALESCE(kerno.kv_get(k[3]), '0');
  IF aclv <> a[7] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  raw := kerno.kv_get(k[1]);
  IF raw IS NULL THEN RETURN '["NOT_CLAIMED"]'; END IF;
  IF (raw::jsonb)->>'tok' IS DISTINCT FROM a[4] AND a[5] <> '1' THEN RETURN kerno.kvs_claimed(k[1], raw); END IF;
  PERFORM kerno.kv_del(ARRAY[k[1]]);
  PERFORM kerno.kv_xadd(k[2], ARRAY['op','release','p',a[1],'by',a[2],'bo',a[3],'forced',a[5],
                                    'at',kerno.kv_now()::text,'rid',a[6]]);
  RETURN '["OK"]';
END $$;

-- ------------------------------------------------------------------ delete.lua
CREATE FUNCTION kerno.kvs_delete(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE aclv text; nw bigint; h text[]; v numeric; ex numeric; live boolean; has_stream boolean; raw text;
  effv numeric;
BEGIN
  IF kerno.kv_exists(ARRAY[k[8]]) = 1 THEN RETURN '["READ_ONLY"]'; END IF;
  aclv := COALESCE(kerno.kv_get(k[9]), '0');
  IF aclv <> a[8] THEN RETURN jsonb_build_array('STALE_ACL', aclv); END IF;
  nw := kerno.kv_now();
  h := kerno.kv_hmget(k[1], ARRAY['v','sz','ex','eb']);
  v := COALESCE(h[1]::numeric, 0);
  ex := COALESCE(h[3]::numeric, 0);
  live := v > 0 AND (ex = 0 OR ex > nw);
  has_stream := kerno.kv_exists(ARRAY[k[2]]) = 1;
  IF NOT live AND NOT has_stream THEN RETURN '["NOT_FOUND"]'; END IF;
  raw := kerno.kv_get(k[3]);
  IF raw IS NOT NULL AND (raw::jsonb)->>'tok' IS DISTINCT FROM a[5] AND a[6] <> '1' THEN
    RETURN kerno.kvs_claimed(k[3], raw);
  END IF;
  effv := CASE WHEN live THEN v ELSE 0 END;
  IF a[2] <> '' AND a[2]::numeric <> effv THEN RETURN jsonb_build_array('VERSION_CONFLICT', kerno.kv_int(effv)); END IF;
  PERFORM kerno.kv_del(ARRAY[k[1], k[2], k[3]]);
  PERFORM kerno.kvs_meter_bytes(k[6], -(COALESCE(h[2]::numeric, 0) + COALESCE(h[4]::numeric, 0)), nw);
  PERFORM kerno.kv_zrem(k[4], ARRAY[a[1]]);
  PERFORM kerno.kv_zrem(k[5], ARRAY[a[1]]);
  PERFORM kerno.kv_xadd(k[7], ARRAY['op','delete','p',a[1],'v',trunc(v)::text,'by',a[3],'bo',a[4],'at',nw::text,
                                    'rid',a[7]]);
  RETURN jsonb_build_array('OK', kerno.kv_int(effv));
END $$;

-- ------------------------------------------------------------------ sweep_one.lua
CREATE FUNCTION kerno.kvs_sweep_one(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); h text[]; v numeric; ex numeric;
BEGIN
  h := kerno.kv_hmget(k[1], ARRAY['v','sz','ex','eb']);
  v := COALESCE(h[1]::numeric, 0);
  ex := COALESCE(h[3]::numeric, 0);
  IF v = 0 THEN
    PERFORM kerno.kv_zrem(k[5], ARRAY[a[1]]);
    PERFORM kerno.kv_zrem(k[4], ARRAY[a[1]]);
    PERFORM kerno.kv_del(ARRAY[k[2]]);
    PERFORM kerno.kv_xadd(k[7], ARRAY['op','expire','p',a[1],'v','0','drift','1','at',nw::text]);
    RETURN '["GONE"]';
  END IF;
  IF ex = 0 THEN PERFORM kerno.kv_zrem(k[5], ARRAY[a[1]]); RETURN '["SKIP"]'; END IF;
  IF ex > nw THEN PERFORM kerno.kv_zadd(k[5], ex, a[1]); RETURN '["SKIP"]'; END IF;
  PERFORM kerno.kv_del(ARRAY[k[1], k[2], k[3]]);
  PERFORM kerno.kvs_meter_bytes(k[6], -(COALESCE(h[2]::numeric, 0) + COALESCE(h[4]::numeric, 0)), nw);
  PERFORM kerno.kv_zrem(k[4], ARRAY[a[1]]);
  PERFORM kerno.kv_zrem(k[5], ARRAY[a[1]]);
  PERFORM kerno.kv_xadd(k[7], ARRAY['op','expire','p',a[1],'v',trunc(v)::text,'at',nw::text]);
  RETURN jsonb_build_array('OK', kerno.kv_int(v));
END $$;

-- ------------------------------------------------------------------ meter_ops.lua
CREATE FUNCTION kerno.kvs_meter_ops_cmd(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE m text[] := kerno.kvs_meter_ops(k[1], k[2], k[3], k[4], a[1]::numeric, a[2]::bigint);
BEGIN
  RETURN jsonb_build_array(m[1], COALESCE(m[2], ''));
END $$;

-- ------------------------------------------------------------------ meter_roll.lua
CREATE FUNCTION kerno.kvs_meter_roll(k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE field text := 'pend:' || a[1]; prev text; nw bigint; s text[]; b numeric; ts numeric; bs numeric;
  r0 numeric; pk numeric; rec text;
BEGIN
  prev := kerno.kv_hget(k[1], field);
  IF prev IS NOT NULL THEN RETURN jsonb_build_array('EXISTS', prev); END IF;
  nw := kerno.kv_now();
  s := kerno.kv_hmget(k[1], ARRAY['b','ts','bs','r0','pk']);
  b := COALESCE(s[1]::numeric, 0);
  ts := COALESCE(s[2]::numeric, nw);
  bs := COALESCE(s[3]::numeric, 0) + b * (nw - ts) / 1000;
  r0 := COALESCE(s[4]::numeric, nw);
  pk := COALESCE(s[5]::numeric, b);
  rec := round(bs, 3)::text || '|' || trunc(r0) || '|' || nw || '|' || trunc(b) || '|' || trunc(pk);
  PERFORM kerno.kv_hset(k[1], ARRAY[field, rec, 'bs', '0', 'ts', nw::text, 'r0', nw::text, 'pk', b::text]);
  RETURN jsonb_build_array('OK', rec);
END $$;

-- ------------------------------------------------------------------ point d'entrée
CREATE FUNCTION kerno.kv_script(p_name text, k text[], a text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM kerno.kv_lock(kerno.kv_slot_of(k[1]));
  RETURN CASE p_name
    WHEN 'admit'      THEN kerno.kvs_admit(k, a)
    WHEN 'write'      THEN kerno.kvs_write(k, a)
    WHEN 'read'       THEN kerno.kvs_read(k, a)
    WHEN 'append'     THEN kerno.kvs_append(k, a)
    WHEN 'claim'      THEN kerno.kvs_claim(k, a)
    WHEN 'release'    THEN kerno.kvs_release(k, a)
    WHEN 'delete'     THEN kerno.kvs_delete(k, a)
    WHEN 'sweep_one'  THEN kerno.kvs_sweep_one(k, a)
    WHEN 'meter_ops'  THEN kerno.kvs_meter_ops_cmd(k, a)
    WHEN 'meter_roll' THEN kerno.kvs_meter_roll(k, a)
  END;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS kerno.kv_script(text, text[], text[]), kerno.kvs_meter_roll(text[], text[]),
  kerno.kvs_meter_ops_cmd(text[], text[]), kerno.kvs_sweep_one(text[], text[]), kerno.kvs_delete(text[], text[]),
  kerno.kvs_release(text[], text[]), kerno.kvs_claim(text[], text[]), kerno.kvs_append(text[], text[]),
  kerno.kvs_read(text[], text[]), kerno.kvs_write(text[], text[]), kerno.kvs_admit(text[], text[]),
  kerno.kvs_claimed(text, text), kerno.kvs_stream_add(text, text, text, bigint, text[], bigint, bigint),
  kerno.kvs_storage_check(text, text, numeric), kerno.kvs_meter_bytes(text, numeric, bigint),
  kerno.kvs_meter_ops(text, text, text, text, numeric, bigint), kerno.kv_int(numeric), kerno.kv_trunc(jsonb);
