-- migrate:up
-- 0015_kv.sql : stockage chaud du bus sur PostgreSQL (mode « tout serverless », sans Valkey).
--
-- Reproduit le sous-ensemble de Valkey utilisé par Kerno (chaînes à expiration, hachages, ensembles
-- triés, flux et groupes de consommateurs) et porte les scripts Lua du bus en PL/pgSQL, avec les
-- mêmes entrées (KEYS, ARGV) et les mêmes réponses. L'atomicité d'un script Lua est obtenue par un
-- verrou de ligne sur l'emplacement du hash tag ({org}) : les scripts d'une même org s'exécutent
-- l'un après l'autre, comme sur Valkey. Aucun verrou consultatif (non garanti sur Serverless SQL).
-- Toutes les heures sont en millisecondes Unix, lues sur l'horloge du serveur PostgreSQL.

CREATE TABLE kerno.kv_key (
  k      text COLLATE "C" PRIMARY KEY,
  typ    "char" NOT NULL CHECK (typ IN ('s','h','z','x')),
  sv     text,                          -- valeur d'une chaîne
  exp_at bigint,                        -- échéance (ms), NULL = persistante
  x_ms   bigint NOT NULL DEFAULT 0,     -- dernier identifiant de flux (ms-seq)
  x_seq  bigint NOT NULL DEFAULT 0
);
CREATE INDEX kv_key_exp_idx ON kerno.kv_key(exp_at) WHERE exp_at IS NOT NULL;

CREATE TABLE kerno.kv_hash (
  k text COLLATE "C" NOT NULL REFERENCES kerno.kv_key(k) ON DELETE CASCADE,
  f text COLLATE "C" NOT NULL,
  v text NOT NULL,
  PRIMARY KEY (k, f)
);

CREATE TABLE kerno.kv_zset (
  k     text COLLATE "C" NOT NULL REFERENCES kerno.kv_key(k) ON DELETE CASCADE,
  m     text COLLATE "C" NOT NULL,
  score float8 NOT NULL,
  PRIMARY KEY (k, m)
);
CREATE INDEX kv_zset_score_idx ON kerno.kv_zset(k, score, m);

CREATE TABLE kerno.kv_stream (
  k      text COLLATE "C" NOT NULL REFERENCES kerno.kv_key(k) ON DELETE CASCADE,
  ms     bigint NOT NULL,
  seq    bigint NOT NULL,
  fields text[] NOT NULL,
  PRIMARY KEY (k, ms, seq)
);

CREATE TABLE kerno.kv_group (
  k        text COLLATE "C" NOT NULL REFERENCES kerno.kv_key(k) ON DELETE CASCADE,
  g        text NOT NULL,
  last_ms  bigint NOT NULL DEFAULT 0,
  last_seq bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (k, g)
);

CREATE TABLE kerno.kv_pending (
  k            text COLLATE "C" NOT NULL,
  g            text NOT NULL,
  ms           bigint NOT NULL,
  seq          bigint NOT NULL,
  consumer     text NOT NULL,
  delivered_at bigint NOT NULL,
  PRIMARY KEY (k, g, ms, seq),
  FOREIGN KEY (k, g) REFERENCES kerno.kv_group(k, g) ON DELETE CASCADE
);

-- Emplacements verrouillés par les scripts (un par hash tag).
CREATE TABLE kerno.kv_slot (slot text COLLATE "C" PRIMARY KEY);

-- ------------------------------------------------------------------ primitives

CREATE FUNCTION kerno.kv_now() RETURNS bigint LANGUAGE sql VOLATILE AS $$
  SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
$$;

-- Type d'une clé vivante ; une clé échue est supprimée au passage (expiration paresseuse).
CREATE FUNCTION kerno.kv_typ(p_k text) RETURNS "char" LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT typ, exp_at INTO r FROM kerno.kv_key WHERE k = p_k;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF r.exp_at IS NOT NULL AND r.exp_at <= kerno.kv_now() THEN
    DELETE FROM kerno.kv_key WHERE k = p_k;
    RETURN NULL;
  END IF;
  RETURN r.typ;
END $$;

CREATE FUNCTION kerno.kv_check(p_k text, p_typ "char") RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE t "char" := kerno.kv_typ(p_k);
BEGIN
  IF t IS NULL THEN RETURN false; END IF;
  IF t <> p_typ THEN
    RAISE EXCEPTION 'WRONGTYPE Operation against a key holding the wrong kind of value (%)', p_k
      USING ERRCODE = 'KV001';
  END IF;
  RETURN true;
END $$;

-- Crée la clé du type demandé si elle n'existe pas (après expiration paresseuse).
CREATE FUNCTION kerno.kv_ensure(p_k text, p_typ "char") RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, p_typ) THEN
    INSERT INTO kerno.kv_key(k, typ) VALUES (p_k, p_typ) ON CONFLICT (k) DO NOTHING;
  END IF;
END $$;

CREATE FUNCTION kerno.kv_lock(p_slot text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kerno.kv_slot(slot) VALUES (p_slot) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM kerno.kv_slot WHERE slot = p_slot FOR UPDATE;
END $$;

CREATE FUNCTION kerno.kv_slot_of(p_k text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(substring(p_k FROM '\{([^}]*)\}'), p_k)
$$;

-- ---- clés
CREATE FUNCTION kerno.kv_del(p_keys text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; k1 text;
BEGIN
  FOREACH k1 IN ARRAY p_keys LOOP
    IF kerno.kv_typ(k1) IS NOT NULL THEN
      DELETE FROM kerno.kv_key WHERE k = k1;
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

CREATE FUNCTION kerno.kv_exists(p_keys text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; k1 text;
BEGIN
  FOREACH k1 IN ARRAY p_keys LOOP
    IF kerno.kv_typ(k1) IS NOT NULL THEN n := n + 1; END IF;
  END LOOP;
  RETURN n;
END $$;

-- Échéance absolue (ms) ; NULL rend la clé persistante. Retourne 1 si la clé existe.
CREATE FUNCTION kerno.kv_expire_at(p_k text, p_at bigint) RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
  IF kerno.kv_typ(p_k) IS NULL THEN RETURN 0; END IF;
  UPDATE kerno.kv_key SET exp_at = p_at WHERE k = p_k;
  RETURN 1;
END $$;

-- -2 : absente, -1 : persistante, sinon ms restantes.
CREATE FUNCTION kerno.kv_pttl(p_k text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE e bigint;
BEGIN
  IF kerno.kv_typ(p_k) IS NULL THEN RETURN -2; END IF;
  SELECT exp_at INTO e FROM kerno.kv_key WHERE k = p_k;
  IF e IS NULL THEN RETURN -1; END IF;
  RETURN greatest(e - kerno.kv_now(), 0);
END $$;

-- ---- chaînes
CREATE FUNCTION kerno.kv_get(p_k text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 's') THEN RETURN NULL; END IF;
  RETURN (SELECT sv FROM kerno.kv_key WHERE k = p_k);
END $$;

-- SET k v [PX px | EXAT/PXAT at] [NX|XX] [KEEPTTL] ; retourne false si la condition échoue.
CREATE FUNCTION kerno.kv_set(p_k text, p_v text, p_exp_at bigint DEFAULT NULL, p_cond text DEFAULT NULL,
                             p_keepttl boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE t "char" := kerno.kv_typ(p_k); ok boolean;
BEGIN
  IF p_cond = 'XX' AND t IS NULL THEN RETURN false; END IF;
  IF p_cond = 'NX' THEN
    IF t IS NOT NULL THEN RETURN false; END IF;
    INSERT INTO kerno.kv_key(k, typ, sv, exp_at) VALUES (p_k, 's', p_v, p_exp_at)
      ON CONFLICT (k) DO NOTHING RETURNING true INTO ok;
    RETURN COALESCE(ok, false);
  END IF;
  IF t IS NOT NULL AND t <> 's' THEN DELETE FROM kerno.kv_key WHERE k = p_k; END IF;
  INSERT INTO kerno.kv_key(k, typ, sv, exp_at) VALUES (p_k, 's', p_v, p_exp_at)
    ON CONFLICT (k) DO UPDATE SET typ = 's', sv = EXCLUDED.sv,
      exp_at = CASE WHEN p_keepttl THEN kerno.kv_key.exp_at ELSE EXCLUDED.exp_at END;
  RETURN true;
END $$;

CREATE FUNCTION kerno.kv_incrby(p_k text, p_n bigint) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE r bigint;
BEGIN
  PERFORM kerno.kv_check(p_k, 's');
  INSERT INTO kerno.kv_key(k, typ, sv) VALUES (p_k, 's', p_n::text)
    ON CONFLICT (k) DO UPDATE SET sv = (kerno.kv_key.sv::bigint + p_n)::text
    RETURNING sv::bigint INTO r;
  RETURN r;
END $$;

CREATE FUNCTION kerno.kv_mget(p_keys text[]) RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE out text[] := '{}'; k1 text; t "char";
BEGIN
  FOREACH k1 IN ARRAY p_keys LOOP
    t := kerno.kv_typ(k1);
    out := out || CASE WHEN t = 's' THEN (SELECT sv FROM kerno.kv_key WHERE k = k1) ELSE NULL END;
  END LOOP;
  RETURN out;
END $$;

-- ---- hachages
CREATE FUNCTION kerno.kv_hset(p_k text, p_fv text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE i integer := 1; n integer := 0; ins boolean;
BEGIN
  PERFORM kerno.kv_ensure(p_k, 'h');
  WHILE i < COALESCE(array_length(p_fv, 1), 0) LOOP
    INSERT INTO kerno.kv_hash(k, f, v) VALUES (p_k, p_fv[i], p_fv[i + 1])
      ON CONFLICT (k, f) DO UPDATE SET v = EXCLUDED.v
      RETURNING (xmax = 0) INTO ins;
    IF ins THEN n := n + 1; END IF;
    i := i + 2;
  END LOOP;
  RETURN n;
END $$;

CREATE FUNCTION kerno.kv_hget(p_k text, p_f text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'h') THEN RETURN NULL; END IF;
  RETURN (SELECT v FROM kerno.kv_hash WHERE k = p_k AND f = p_f);
END $$;

CREATE FUNCTION kerno.kv_hmget(p_k text, p_fs text[]) RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE live boolean := kerno.kv_check(p_k, 'h');
BEGIN
  RETURN ARRAY(SELECT CASE WHEN live THEN h.v END
                  FROM unnest(p_fs) WITH ORDINALITY AS o(f, i)
                  LEFT JOIN kerno.kv_hash h ON h.k = p_k AND h.f = o.f
                 ORDER BY o.i);
END $$;

CREATE FUNCTION kerno.kv_hgetall(p_k text) RETURNS text[] LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'h') THEN RETURN '{}'; END IF;
  RETURN COALESCE((SELECT array_agg(x ORDER BY f, j)
                     FROM kerno.kv_hash, LATERAL unnest(ARRAY[f, v]) WITH ORDINALITY AS u(x, j)
                    WHERE k = p_k), '{}');
END $$;

CREATE FUNCTION kerno.kv_hincrby(p_k text, p_f text, p_n numeric) RETURNS numeric LANGUAGE plpgsql AS $$
DECLARE r numeric;
BEGIN
  PERFORM kerno.kv_ensure(p_k, 'h');
  INSERT INTO kerno.kv_hash(k, f, v) VALUES (p_k, p_f, p_n::text)
    ON CONFLICT (k, f) DO UPDATE SET v = (kerno.kv_hash.v::numeric + p_n)::text
    RETURNING v::numeric INTO r;
  RETURN r;
END $$;

CREATE FUNCTION kerno.kv_hdel(p_k text, p_fs text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NOT kerno.kv_check(p_k, 'h') THEN RETURN 0; END IF;
  DELETE FROM kerno.kv_hash WHERE k = p_k AND f = ANY(p_fs);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF NOT EXISTS (SELECT 1 FROM kerno.kv_hash WHERE k = p_k) THEN DELETE FROM kerno.kv_key WHERE k = p_k; END IF;
  RETURN n;
END $$;

-- ---- ensembles triés
-- p_flag : '' | 'NX' | 'XX' | 'LT' | 'GT'
CREATE FUNCTION kerno.kv_zadd(p_k text, p_score float8, p_m text, p_flag text DEFAULT '') RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE cur float8; found_ boolean;
BEGIN
  PERFORM kerno.kv_ensure(p_k, 'z');
  SELECT score INTO cur FROM kerno.kv_zset WHERE k = p_k AND m = p_m FOR UPDATE;
  found_ := FOUND;
  IF NOT found_ THEN
    IF p_flag = 'XX' THEN RETURN 0; END IF;
    INSERT INTO kerno.kv_zset(k, m, score) VALUES (p_k, p_m, p_score)
      ON CONFLICT (k, m) DO UPDATE SET score = EXCLUDED.score;
    RETURN 1;
  END IF;
  IF p_flag = 'NX' OR (p_flag = 'LT' AND p_score >= cur) OR (p_flag = 'GT' AND p_score <= cur) THEN RETURN 0; END IF;
  UPDATE kerno.kv_zset SET score = p_score WHERE k = p_k AND m = p_m;
  RETURN 0;
END $$;

CREATE FUNCTION kerno.kv_zrem(p_k text, p_ms text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NOT kerno.kv_check(p_k, 'z') THEN RETURN 0; END IF;
  DELETE FROM kerno.kv_zset WHERE k = p_k AND m = ANY(p_ms);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF NOT EXISTS (SELECT 1 FROM kerno.kv_zset WHERE k = p_k) THEN DELETE FROM kerno.kv_key WHERE k = p_k; END IF;
  RETURN n;
END $$;

CREATE FUNCTION kerno.kv_zscore(p_k text, p_m text) RETURNS float8 LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'z') THEN RETURN NULL; END IF;
  RETURN (SELECT score FROM kerno.kv_zset WHERE k = p_k AND m = p_m);
END $$;

-- Rangs (0 = premier, négatifs depuis la fin), retourne [m, score, m, score…] si p_ws.
CREATE FUNCTION kerno.kv_zrange(p_k text, p_start bigint, p_stop bigint, p_ws boolean DEFAULT false)
RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE n bigint; a bigint; b bigint;
BEGIN
  IF NOT kerno.kv_check(p_k, 'z') THEN RETURN '{}'; END IF;
  SELECT count(*) INTO n FROM kerno.kv_zset WHERE k = p_k;
  a := CASE WHEN p_start < 0 THEN greatest(n + p_start, 0) ELSE p_start END;
  b := CASE WHEN p_stop < 0 THEN n + p_stop ELSE least(p_stop, n - 1) END;
  IF a > b THEN RETURN '{}'; END IF;
  RETURN COALESCE((SELECT array_agg(x ORDER BY rn, j) FROM (
      SELECT m, score, row_number() OVER (ORDER BY score, m) - 1 AS rn FROM kerno.kv_zset WHERE k = p_k) z,
      LATERAL unnest(CASE WHEN p_ws THEN ARRAY[m, kerno.kv_fmt(score)] ELSE ARRAY[m] END) WITH ORDINALITY AS u(x, j)
    WHERE rn BETWEEN a AND b), '{}');
END $$;

-- Formatage d'un score comme Valkey (entier sans décimale).
CREATE FUNCTION kerno.kv_fmt(x float8) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x = trunc(x) AND abs(x) < 1e17 THEN trunc(x)::bigint::text ELSE x::text END
$$;

CREATE FUNCTION kerno.kv_zrangebyscore(p_k text, p_min float8, p_max float8, p_off bigint DEFAULT 0,
                                       p_count bigint DEFAULT NULL, p_ws boolean DEFAULT false)
RETURNS text[] LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'z') THEN RETURN '{}'; END IF;
  RETURN COALESCE((SELECT array_agg(x ORDER BY score, m, j) FROM (
      SELECT m, score FROM kerno.kv_zset WHERE k = p_k AND score BETWEEN p_min AND p_max
       ORDER BY score, m OFFSET p_off LIMIT p_count) z,
      LATERAL unnest(CASE WHEN p_ws THEN ARRAY[m, kerno.kv_fmt(score)] ELSE ARRAY[m] END) WITH ORDINALITY AS u(x, j)),
    '{}');
END $$;

-- Bornes lexicographiques Valkey : '-', '+', '[x' (inclusive), '(x' (exclusive). Ordre binaire.
CREATE FUNCTION kerno.kv_zrangebylex(p_k text, p_min text, p_max text, p_off bigint DEFAULT 0,
                                     p_count bigint DEFAULT NULL)
RETURNS text[] LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'z') THEN RETURN '{}'; END IF;
  RETURN COALESCE((SELECT array_agg(m ORDER BY m) FROM (
    SELECT m FROM kerno.kv_zset WHERE k = p_k
       AND (p_min = '-' OR (left(p_min, 1) = '[' AND m >= substr(p_min, 2) COLLATE "C")
                        OR (left(p_min, 1) = '(' AND m >  substr(p_min, 2) COLLATE "C"))
       AND (p_max = '+' OR (left(p_max, 1) = '[' AND m <= substr(p_max, 2) COLLATE "C")
                        OR (left(p_max, 1) = '(' AND m <  substr(p_max, 2) COLLATE "C"))
     ORDER BY m OFFSET p_off LIMIT p_count) z), '{}');
END $$;

-- ---- flux
CREATE FUNCTION kerno.kv_id_ms(p_id text) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT split_part(p_id, '-', 1)::bigint
$$;
CREATE FUNCTION kerno.kv_id_seq(p_id text, p_default bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN position('-' IN p_id) > 0 THEN split_part(p_id, '-', 2)::bigint ELSE p_default END
$$;

CREATE FUNCTION kerno.kv_xadd(p_k text, p_fields text[]) RETURNS text LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); r record;
BEGIN
  PERFORM kerno.kv_ensure(p_k, 'x');
  UPDATE kerno.kv_key
     SET x_seq = CASE WHEN nw > x_ms THEN 0 ELSE x_seq + 1 END,
         x_ms  = greatest(nw, x_ms)
   WHERE k = p_k RETURNING x_ms, x_seq INTO r;
  INSERT INTO kerno.kv_stream(k, ms, seq, fields) VALUES (p_k, r.x_ms, r.x_seq, p_fields);
  RETURN r.x_ms || '-' || r.x_seq;
END $$;

-- XADD avec identifiant explicite (réhydratation) : doit être supérieur au dernier identifiant.
CREATE FUNCTION kerno.kv_xadd_id(p_k text, p_id text, p_fields text[]) RETURNS text LANGUAGE plpgsql AS $$
DECLARE ms_ bigint := kerno.kv_id_ms(p_id); seq_ bigint := kerno.kv_id_seq(p_id, 0); r record;
BEGIN
  PERFORM kerno.kv_ensure(p_k, 'x');
  SELECT x_ms, x_seq INTO r FROM kerno.kv_key WHERE k = p_k FOR UPDATE;
  IF (ms_, seq_) <= (r.x_ms, r.x_seq) AND EXISTS (SELECT 1 FROM kerno.kv_stream WHERE k = p_k) THEN
    RAISE EXCEPTION 'ERR The ID specified in XADD is equal or smaller than the target stream top item'
      USING ERRCODE = 'KV005';
  END IF;
  UPDATE kerno.kv_key SET x_ms = ms_, x_seq = seq_ WHERE k = p_k;
  INSERT INTO kerno.kv_stream(k, ms, seq, fields) VALUES (p_k, ms_, seq_, p_fields);
  RETURN ms_ || '-' || seq_;
END $$;

CREATE FUNCTION kerno.kv_xlen(p_k text) RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'x') THEN RETURN 0; END IF;
  RETURN (SELECT count(*) FROM kerno.kv_stream WHERE k = p_k);
END $$;

-- Entrées [id, [champs]] entre deux bornes ('-', '+', 'ms', 'ms-seq', '(' = exclusive), ordre croissant
-- ou décroissant.
CREATE FUNCTION kerno.kv_xrange(p_k text, p_lo text, p_hi text, p_count bigint DEFAULT NULL, p_rev boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE lo_ms bigint; lo_seq bigint; hi_ms bigint; hi_seq bigint; lo_x boolean := false; hi_x boolean := false;
  lo text := p_lo; hi text := p_hi;
BEGIN
  IF NOT kerno.kv_check(p_k, 'x') THEN RETURN '[]'; END IF;
  IF left(lo, 1) = '(' THEN lo_x := true; lo := substr(lo, 2); END IF;
  IF left(hi, 1) = '(' THEN hi_x := true; hi := substr(hi, 2); END IF;
  IF lo = '-' THEN lo_ms := -1; lo_seq := 0; ELSE lo_ms := kerno.kv_id_ms(lo); lo_seq := kerno.kv_id_seq(lo, 0); END IF;
  IF hi = '+' THEN hi_ms := 9223372036854775807; hi_seq := 9223372036854775807;
  ELSE hi_ms := kerno.kv_id_ms(hi); hi_seq := kerno.kv_id_seq(hi, 9223372036854775807); END IF;
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_array(ms || '-' || seq, to_jsonb(fields))
                            ORDER BY CASE WHEN p_rev THEN -ms END, CASE WHEN p_rev THEN -seq END, ms, seq)
    FROM (SELECT ms, seq, fields FROM kerno.kv_stream
           WHERE k = p_k
             AND CASE WHEN lo_x THEN (ms, seq) > (lo_ms, lo_seq) ELSE (ms, seq) >= (lo_ms, lo_seq) END
             AND CASE WHEN hi_x THEN (ms, seq) < (hi_ms, hi_seq) ELSE (ms, seq) <= (hi_ms, hi_seq) END
           ORDER BY CASE WHEN p_rev THEN -ms END, CASE WHEN p_rev THEN -seq END, ms, seq
           LIMIT p_count) s), '[]');
END $$;

CREATE FUNCTION kerno.kv_xdel(p_k text, p_ids text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NOT kerno.kv_check(p_k, 'x') THEN RETURN 0; END IF;
  DELETE FROM kerno.kv_stream s USING unnest(p_ids) AS i(id)
   WHERE s.k = p_k AND s.ms = kerno.kv_id_ms(i.id) AND s.seq = kerno.kv_id_seq(i.id, 0);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- XTRIM MINID : supprime les entrées strictement antérieures à p_id.
CREATE FUNCTION kerno.kv_xtrim_minid(p_k text, p_id text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NOT kerno.kv_check(p_k, 'x') THEN RETURN 0; END IF;
  DELETE FROM kerno.kv_stream WHERE k = p_k AND (ms, seq) < (kerno.kv_id_ms(p_id), kerno.kv_id_seq(p_id, 0));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- ---- groupes de consommateurs (sous-ensemble utilisé par le persister)
CREATE FUNCTION kerno.kv_xgroup_create(p_k text, p_g text, p_id text, p_mkstream boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 'x') THEN
    IF NOT p_mkstream THEN RAISE EXCEPTION 'ERR no such key' USING ERRCODE = 'KV002'; END IF;
    PERFORM kerno.kv_ensure(p_k, 'x');
  END IF;
  IF EXISTS (SELECT 1 FROM kerno.kv_group WHERE k = p_k AND g = p_g) THEN
    RAISE EXCEPTION 'BUSYGROUP Consumer Group name already exists' USING ERRCODE = 'KV003';
  END IF;
  INSERT INTO kerno.kv_group(k, g, last_ms, last_seq)
  SELECT p_k, p_g,
         CASE WHEN p_id = '$' THEN x_ms ELSE kerno.kv_id_ms(p_id) END,
         CASE WHEN p_id = '$' THEN x_seq ELSE kerno.kv_id_seq(p_id, 0) END
    FROM kerno.kv_key WHERE k = p_k;
END $$;

-- XREADGROUP … STREAMS k '>' : nouvelles entrées, marquées en attente pour le consommateur.
CREATE FUNCTION kerno.kv_xreadgroup(p_k text, p_g text, p_consumer text, p_count bigint) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE gr record; nw bigint := kerno.kv_now(); res jsonb; lm bigint; ls bigint;
BEGIN
  SELECT * INTO gr FROM kerno.kv_group WHERE k = p_k AND g = p_g FOR UPDATE;
  IF NOT FOUND OR NOT kerno.kv_check(p_k, 'x') THEN
    RAISE EXCEPTION 'NOGROUP No such key or consumer group' USING ERRCODE = 'KV004';
  END IF;
  WITH s AS (SELECT ms, seq, fields FROM kerno.kv_stream
              WHERE k = p_k AND (ms, seq) > (gr.last_ms, gr.last_seq) ORDER BY ms, seq LIMIT p_count),
       ins AS (INSERT INTO kerno.kv_pending(k, g, ms, seq, consumer, delivered_at)
               SELECT p_k, p_g, ms, seq, p_consumer, nw FROM s
               ON CONFLICT (k, g, ms, seq) DO UPDATE SET consumer = EXCLUDED.consumer,
                 delivered_at = EXCLUDED.delivered_at
               RETURNING 1)
  SELECT jsonb_agg(jsonb_build_array(ms || '-' || seq, to_jsonb(fields)) ORDER BY ms, seq),
         (array_agg(ms ORDER BY ms DESC, seq DESC))[1], (array_agg(seq ORDER BY ms DESC, seq DESC))[1]
    INTO res, lm, ls FROM s;
  IF res IS NULL THEN RETURN NULL; END IF;
  UPDATE kerno.kv_group SET last_ms = lm, last_seq = ls WHERE k = p_k AND g = p_g;
  RETURN res;
END $$;

-- XAUTOCLAIM k g consumer min_idle 0 COUNT n → ['0-0', entrées] (entrées supprimées : retirées).
CREATE FUNCTION kerno.kv_xautoclaim(p_k text, p_g text, p_consumer text, p_min_idle bigint, p_count bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE nw bigint := kerno.kv_now(); res jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM kerno.kv_group WHERE k = p_k AND g = p_g) THEN
    RAISE EXCEPTION 'NOGROUP No such key or consumer group' USING ERRCODE = 'KV004';
  END IF;
  DELETE FROM kerno.kv_pending p WHERE p.k = p_k AND p.g = p_g
     AND NOT EXISTS (SELECT 1 FROM kerno.kv_stream s WHERE s.k = p.k AND s.ms = p.ms AND s.seq = p.seq);
  WITH c AS (SELECT ms, seq FROM kerno.kv_pending
              WHERE k = p_k AND g = p_g AND delivered_at <= nw - p_min_idle
              ORDER BY ms, seq LIMIT p_count FOR UPDATE),
       u AS (UPDATE kerno.kv_pending p SET consumer = p_consumer, delivered_at = nw
               FROM c WHERE p.k = p_k AND p.g = p_g AND p.ms = c.ms AND p.seq = c.seq RETURNING p.ms, p.seq)
  SELECT jsonb_agg(jsonb_build_array(s.ms || '-' || s.seq, to_jsonb(s.fields)) ORDER BY s.ms, s.seq) INTO res
    FROM u JOIN kerno.kv_stream s ON s.k = p_k AND s.ms = u.ms AND s.seq = u.seq;
  RETURN jsonb_build_array('0-0', COALESCE(res, '[]'::jsonb));
END $$;

CREATE FUNCTION kerno.kv_xack(p_k text, p_g text, p_ids text[]) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  DELETE FROM kerno.kv_pending p USING unnest(p_ids) AS i(id)
   WHERE p.k = p_k AND p.g = p_g AND p.ms = kerno.kv_id_ms(i.id) AND p.seq = kerno.kv_id_seq(i.id, 0);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- XPENDING k g (forme résumée) : [nombre, plus petit id, plus grand id, [[consommateur, nombre]…]]
CREATE FUNCTION kerno.kv_xpending(p_k text, p_g text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    (SELECT count(*) FROM kerno.kv_pending WHERE k = p_k AND g = p_g),
    (SELECT ms || '-' || seq FROM kerno.kv_pending WHERE k = p_k AND g = p_g ORDER BY ms, seq LIMIT 1),
    (SELECT ms || '-' || seq FROM kerno.kv_pending WHERE k = p_k AND g = p_g ORDER BY ms DESC, seq DESC LIMIT 1),
    (SELECT jsonb_agg(jsonb_build_array(consumer, n::text)) FROM
       (SELECT consumer, count(*) AS n FROM kerno.kv_pending WHERE k = p_k AND g = p_g GROUP BY consumer) c))
$$;

-- XINFO GROUPS k : [[name, g, consumers, n, pending, n, last-delivered-id, id]…]
CREATE FUNCTION kerno.kv_xinfo_groups(p_k text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_array(
           'name', g.g,
           'consumers', (SELECT count(DISTINCT consumer) FROM kerno.kv_pending p WHERE p.k = g.k AND p.g = g.g),
           'pending', (SELECT count(*) FROM kerno.kv_pending p WHERE p.k = g.k AND p.g = g.g),
           'last-delivered-id', g.last_ms || '-' || g.last_seq) ORDER BY g.g), '[]')
    FROM kerno.kv_group g WHERE g.k = p_k
$$;

-- SCAN : motif glob ('*', '?') converti en LIKE ; curseur = dernière clé rendue.
CREATE FUNCTION kerno.kv_scan(p_after text, p_like text, p_count bigint) RETURNS text[] LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(k ORDER BY k), '{}') FROM (
    SELECT k FROM kerno.kv_key
     WHERE k > p_after AND k LIKE p_like AND (exp_at IS NULL OR exp_at > kerno.kv_now())
     ORDER BY k LIMIT p_count) s
$$;

-- Ménage des clés échues (le balayeur l'appelle ; les lectures expirent déjà paresseusement).
CREATE FUNCTION kerno.kv_purge_expired(p_limit integer DEFAULT 1000) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  DELETE FROM kerno.kv_key WHERE k IN (
    SELECT k FROM kerno.kv_key WHERE exp_at <= kerno.kv_now() ORDER BY exp_at LIMIT p_limit);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Rôles applicatifs (mode avec rôles PostgreSQL : local, Managed Database). Sur Serverless SQL, il
-- n'y a pas de rôles Kerno : l'accès passe par les permissions IAM de la base.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON kerno.kv_key, kerno.kv_hash, kerno.kv_zset, kerno.kv_stream,
             kerno.kv_group, kerno.kv_pending, kerno.kv_slot
             TO kerno_bus, kerno_worker, kerno_control, kerno_retention';
  END IF;
END $$;

-- migrate:down
DROP TABLE IF EXISTS kerno.kv_pending, kerno.kv_group, kerno.kv_stream, kerno.kv_zset, kerno.kv_hash,
  kerno.kv_key, kerno.kv_slot CASCADE;
