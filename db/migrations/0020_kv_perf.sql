-- migrate:up
-- 0020_kv_perf.sql : fonctions chaudes du stockage chaud PostgreSQL, réécrites pour la vitesse.
--
-- Les scripts d'une org s'exécutent l'un après l'autre sous le verrou {org} : chaque microseconde
-- gagnée dans un script est gagnée par tous ceux qui attendent derrière. Les petites fonctions SQL
-- appelées depuis PL/pgSQL n'y sont pas intégrées (un exécuteur par appel, ≈ 50 µs) ; en PL/pgSQL,
-- une expression simple est évaluée sans passer par l'exécuteur. Mêmes signatures, mêmes résultats.

CREATE OR REPLACE FUNCTION kerno.kv_now() RETURNS bigint LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  RETURN floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_slot_of(p_k text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE i integer := strpos(p_k, '{'); j integer;
BEGIN
  IF i = 0 THEN RETURN p_k; END IF;
  j := strpos(substr(p_k, i + 1), '}');
  IF j = 0 THEN RETURN p_k; END IF;
  RETURN substr(p_k, i + 1, j - 1);
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_typ(p_k text) RETURNS "char" LANGUAGE plpgsql AS $$
DECLARE t "char"; e bigint;
BEGIN
  SELECT typ, exp_at INTO t, e FROM kerno.kv_key WHERE k = p_k;
  IF t IS NULL THEN RETURN NULL; END IF;
  IF e IS NOT NULL AND e <= floor(extract(epoch FROM clock_timestamp()) * 1000) THEN
    DELETE FROM kerno.kv_key WHERE k = p_k;
    RETURN NULL;
  END IF;
  RETURN t;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_check(p_k text, p_typ "char") RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE t "char"; e bigint;
BEGIN
  SELECT typ, exp_at INTO t, e FROM kerno.kv_key WHERE k = p_k;
  IF t IS NULL THEN RETURN false; END IF;
  IF e IS NOT NULL AND e <= floor(extract(epoch FROM clock_timestamp()) * 1000) THEN
    DELETE FROM kerno.kv_key WHERE k = p_k;
    RETURN false;
  END IF;
  IF t <> p_typ THEN
    RAISE EXCEPTION 'WRONGTYPE Operation against a key holding the wrong kind of value (%)', p_k
      USING ERRCODE = 'KV001';
  END IF;
  RETURN true;
END $$;

-- L'emplacement existe presque toujours : on le verrouille d'abord, on ne l'insère qu'au besoin.
CREATE OR REPLACE FUNCTION kerno.kv_lock(p_slot text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM kerno.kv_slot WHERE slot = p_slot FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO kerno.kv_slot(slot) VALUES (p_slot) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM kerno.kv_slot WHERE slot = p_slot FOR UPDATE;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_get(p_k text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE t "char"; e bigint; v text;
BEGIN
  SELECT typ, exp_at, sv INTO t, e, v FROM kerno.kv_key WHERE k = p_k;
  IF t IS NULL THEN RETURN NULL; END IF;
  IF e IS NOT NULL AND e <= floor(extract(epoch FROM clock_timestamp()) * 1000) THEN
    DELETE FROM kerno.kv_key WHERE k = p_k;
    RETURN NULL;
  END IF;
  IF t <> 's' THEN
    RAISE EXCEPTION 'WRONGTYPE Operation against a key holding the wrong kind of value (%)', p_k
      USING ERRCODE = 'KV001';
  END IF;
  RETURN v;
END $$;

-- Coupe un tableau au premier null ; sans null (cas courant), le tableau est rendu tel quel.
CREATE OR REPLACE FUNCTION kerno.kv_trunc(a jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n integer := jsonb_array_length(a); i integer := 0;
BEGIN
  WHILE i < n AND jsonb_typeof(a -> i) <> 'null' LOOP i := i + 1; END LOOP;
  WHILE n > i LOOP a := a - (n - 1); n := n - 1; END LOOP;
  RETURN a;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_int(x numeric) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF x IS NULL THEN RETURN 'null'::jsonb; END IF;
  RETURN to_jsonb(trunc(x)::bigint);
END $$;

-- migrate:down
CREATE OR REPLACE FUNCTION kerno.kv_now() RETURNS bigint LANGUAGE sql VOLATILE AS $$
  SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
$$;

CREATE OR REPLACE FUNCTION kerno.kv_slot_of(p_k text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(substring(p_k FROM '\{([^}]*)\}'), p_k)
$$;

CREATE OR REPLACE FUNCTION kerno.kv_typ(p_k text) RETURNS "char" LANGUAGE plpgsql AS $$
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

CREATE OR REPLACE FUNCTION kerno.kv_check(p_k text, p_typ "char") RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE t "char" := kerno.kv_typ(p_k);
BEGIN
  IF t IS NULL THEN RETURN false; END IF;
  IF t <> p_typ THEN
    RAISE EXCEPTION 'WRONGTYPE Operation against a key holding the wrong kind of value (%)', p_k
      USING ERRCODE = 'KV001';
  END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_lock(p_slot text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kerno.kv_slot(slot) VALUES (p_slot) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM kerno.kv_slot WHERE slot = p_slot FOR UPDATE;
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_get(p_k text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF NOT kerno.kv_check(p_k, 's') THEN RETURN NULL; END IF;
  RETURN (SELECT sv FROM kerno.kv_key WHERE k = p_k);
END $$;

CREATE OR REPLACE FUNCTION kerno.kv_trunc(a jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_agg(e ORDER BY i), '[]'::jsonb) FROM jsonb_array_elements(a) WITH ORDINALITY AS t(e, i)
   WHERE i < COALESCE((SELECT min(j) FROM jsonb_array_elements(a) WITH ORDINALITY AS u(x, j) WHERE x = 'null'::jsonb), 1e9)
$$;

CREATE OR REPLACE FUNCTION kerno.kv_int(x numeric) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x IS NULL THEN 'null'::jsonb ELSE to_jsonb(trunc(x)::bigint) END
$$;
