-- migrate:up
-- 0026_search.sql : recherche plein texte dans le contenu des topics (memory_search). Sans extension
-- (Serverless SQL, PostgreSQL de dev et de CI) : configurations intégrées 'french' (racines) et
-- 'simple' (mots exacts, anglais, noms propres), accents repliés par translate(), chemin pondéré A.
-- Le contenu indexé est limité aux 100 000 premiers caractères (plafond de taille d'un tsvector).
-- Le repli doit rester identique à searchFold() (packages/bus/src/revisions.ts) : une lettre pour une
-- lettre, pour que les positions des extraits concordent.
CREATE OR REPLACE FUNCTION kerno.search_fold(t text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT lower(translate(t,
    'àâäáãåçéèêëíìîïñóòôöõúùûüýÿœæÀÂÄÁÃÅÇÉÈÊËÍÌÎÏÑÓÒÔÖÕÚÙÛÜÝŸŒÆ',
    'aaaaaaceeeeiiiinooooouuuuyyoaaaaaaaceeeeiiiinooooouuuuyyoa'))
$$;

CREATE OR REPLACE FUNCTION kerno.search_tsv(path text, content text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('simple'::regconfig, kerno.search_fold(translate(path, '/-_.', '    '))), 'A')
      || setweight(to_tsvector('french'::regconfig, kerno.search_fold(left(coalesce(content, ''), 100000))), 'B')
      || setweight(to_tsvector('simple'::regconfig, kerno.search_fold(left(coalesce(content, ''), 100000))), 'C')
$$;

CREATE INDEX IF NOT EXISTS topics_search_idx ON kerno.topics USING gin (kerno.search_tsv(path, content));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'GRANT SELECT ON kerno.topics, kerno.topic_events TO kerno_bus';
    EXECUTE 'GRANT EXECUTE ON FUNCTION kerno.search_fold(text), kerno.search_tsv(text, text) TO kerno_bus';
  END IF;
END $$;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_bus') THEN
    EXECUTE 'REVOKE SELECT ON kerno.topics, kerno.topic_events FROM kerno_bus';
  END IF;
END $$;
DROP INDEX IF EXISTS kerno.topics_search_idx;
DROP FUNCTION IF EXISTS kerno.search_tsv(text, text);
DROP FUNCTION IF EXISTS kerno.search_fold(text);
