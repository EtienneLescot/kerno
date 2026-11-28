-- migrate:up
-- 0007_topics.sql
CREATE TABLE kerno.topics (
  org_id          uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  path            text NOT NULL CHECK (kerno.is_valid_topic(path)),
  version         bigint NOT NULL CHECK (version > 0),
  content         text NOT NULL,
  content_type    text NOT NULL CHECK (content_type IN ('text/markdown','text/plain','application/json')),
  size_bytes      integer NOT NULL CHECK (size_bytes >= 0),
  content_sha256  bytea NOT NULL CHECK (octet_length(content_sha256) = 32),
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  updated_by      text NOT NULL,          -- référence principal : 'k:<key_id>' | 'u:<user_id>'
  updated_by_org  uuid NOT NULL,          -- ≠ org_id si écriture par un partenaire
  expires_at      timestamptz,
  PRIMARY KEY (org_id, path)
);
CREATE INDEX topics_prefix_idx ON kerno.topics(org_id, path text_pattern_ops);
CREATE INDEX topics_expiry_idx ON kerno.topics(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE kerno.topic_revisions (
  org_id          uuid NOT NULL REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  version         bigint NOT NULL,
  path            text NOT NULL,
  previous_version bigint NOT NULL,
  content         text NOT NULL,
  content_type    text NOT NULL,
  content_sha256  bytea NOT NULL,
  written_by      text NOT NULL,
  written_by_org  uuid NOT NULL,
  written_at      timestamptz NOT NULL,
  purge_after     timestamptz NOT NULL,     -- min(TTL du topic, rétention du compte)
  PRIMARY KEY (org_id, version)
);
CREATE INDEX topic_revisions_path_idx ON kerno.topic_revisions(org_id, path, version DESC);
CREATE INDEX topic_revisions_purge_idx ON kerno.topic_revisions(purge_after);

CREATE TABLE kerno.topic_events (
  org_id        uuid NOT NULL,
  path          text NOT NULL,
  stream_id     text NOT NULL CHECK (stream_id ~ '^[0-9]+-[0-9]+$'),
  occurred_at   timestamptz NOT NULL,
  entry         text NOT NULL,
  entry_sha256  bytea NOT NULL,
  written_by    text NOT NULL,
  written_by_org uuid NOT NULL,
  purge_after   timestamptz NOT NULL,
  PRIMARY KEY (org_id, path, stream_id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX topic_events_purge_idx ON kerno.topic_events(purge_after);

-- Plancher de séquence utilisé à la réhydratation (§2.6)
CREATE TABLE kerno.org_seq_floor (
  org_id      uuid PRIMARY KEY REFERENCES kerno.orgs(id) ON DELETE CASCADE,
  max_version bigint NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- migrate:down
DROP TABLE IF EXISTS kerno.org_seq_floor, kerno.topic_events, kerno.topic_revisions, kerno.topics CASCADE;
