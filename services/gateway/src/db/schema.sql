-- Gateway schema.
--
-- Applied idempotently at boot by src/db/index.ts. A migration tool would be
-- the right answer for a long-lived product; for a system this size one
-- idempotent script is easier to read and to defend in a walkthrough, and it
-- cannot drift from the code that uses it.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  -- scrypt, see src/auth/password.ts. Never a fast hash: unlike API keys,
  -- passwords are low-entropy and must be expensive to guess.
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-user API keys for the MCP endpoint.
--
-- Only a hash is stored, so a database dump does not yield working keys. The
-- hash is HMAC-SHA256 with a server-side pepper rather than bcrypt or scrypt:
-- the key is 32 bytes of CSPRNG output, so there is nothing to brute force, and
-- a deliberately slow hash would add that cost to EVERY MCP call on the hot
-- path. `prefix` is stored in clear so a lookup is one indexed query instead of
-- a scan over every key.
CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS api_keys_prefix_idx  ON api_keys (prefix);
CREATE INDEX IF NOT EXISTS api_keys_user_id_idx ON api_keys (user_id);

-- Registered upstream MCP servers.
--
-- `slug` is the admin-assigned, immutable, unique identifier used to namespace
-- tool names. It deliberately forbids underscores so that the first '__' in an
-- exposed tool name is an unambiguous separator. See src/mcp/naming.ts.
--
-- The upstream credential is stored as AES-256-GCM ciphertext under a key from
-- a Kubernetes Secret, and is write-only through the API.
CREATE TABLE IF NOT EXISTS upstream_servers (
  id                    TEXT PRIMARY KEY,
  slug                  TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  url                   TEXT NOT NULL,
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  credential_header     TEXT,
  credential_ciphertext TEXT,
  -- 'modern' (2026-07-28) or 'legacy' (2025-era), cached so reconnects and
  -- extra replicas skip the negotiation probe. Timestamped because a stale
  -- legacy verdict succeeds silently and would hide an upgraded upstream.
  protocol_era          TEXT,
  protocol_era_at       TIMESTAMPTZ,
  status                TEXT NOT NULL DEFAULT 'unknown'
                          CHECK (status IN ('connected', 'unreachable', 'disabled', 'unknown')),
  status_reason         TEXT,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  last_probe_at         TIMESTAMPTZ,
  call_timeout_ms       INTEGER NOT NULL DEFAULT 30000,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The aggregated tool catalog.
--
-- tools/list is served from THIS table, never by fanning out to upstreams, so
-- one slow or dead server cannot delay or break listing for the others. A
-- background loop refreshes it.
--
-- definition_sha256 pins the tool definition at the moment an admin approved
-- it. If an upstream later changes a description, the hash changes and the tool
-- is withheld pending re-approval. That is the defence against a "rug pull",
-- where a server earns trust and then rewrites its tool descriptions to steer
-- the model.
CREATE TABLE IF NOT EXISTS tool_catalog (
  server_id         TEXT NOT NULL REFERENCES upstream_servers(id) ON DELETE CASCADE,
  original_name     TEXT NOT NULL,
  exposed_name      TEXT NOT NULL,
  title             TEXT,
  description       TEXT,
  input_schema      JSONB NOT NULL,
  output_schema     JSONB,
  annotations       JSONB,
  definition_sha256 TEXT NOT NULL,
  approved          BOOLEAN NOT NULL DEFAULT TRUE,
  changed_pending   BOOLEAN NOT NULL DEFAULT FALSE,
  previous_sha256   TEXT,
  -- The description as it was when last approved.
  --
  -- Storing the hash alone was not enough to be useful: it proves something
  -- changed but shows an admin nothing to review, so the Approve button was a
  -- blind click. A description is the field an attacker actually rewrites to
  -- steer a model, so keeping the previous text is what makes re-approval a
  -- real decision rather than a formality.
  previous_description TEXT,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, original_name)
);
CREATE UNIQUE INDEX IF NOT EXISTS tool_catalog_exposed_idx ON tool_catalog (exposed_name);

-- Per-role tool permissions.
--
-- A rule may target a whole server or a single exposed tool. Absence of a rule
-- means "allowed", so the default surface is the full catalog and an admin
-- subtracts from it. Deny wins over allow.
CREATE TABLE IF NOT EXISTS tool_policies (
  id           TEXT PRIMARY KEY,
  role         TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  server_id    TEXT REFERENCES upstream_servers(id) ON DELETE CASCADE,
  exposed_name TEXT,
  effect       TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (server_id IS NOT NULL OR exposed_name IS NOT NULL)
);

-- A global rule (one that names a tool rather than a server) must be unique per
-- role and effect.
--
-- Without this, the seeders raced and inserted duplicates. denyHazardousTools()
-- runs both at boot and from the catalogue-change handler, and on a fresh start
-- those fire milliseconds apart; each read the existing rules, each saw its rule
-- absent, and each inserted. The live database ended up with every hazardous
-- denial twice, growing by another copy on every catalogue change. Read-then-
-- write is not a uniqueness check when two callers can interleave, so the
-- constraint belongs in the database.
--
-- The DELETE collapses what the race already created, and has to run first
-- because CREATE UNIQUE INDEX fails on existing duplicates. Both statements are
-- idempotent, which matters because this file is applied on every boot.
DELETE FROM tool_policies p
 USING tool_policies q
 WHERE p.id > q.id
   AND p.server_id IS NULL AND q.server_id IS NULL
   AND p.role = q.role
   AND p.exposed_name = q.exposed_name
   AND p.effect = q.effect;

CREATE UNIQUE INDEX IF NOT EXISTS tool_policies_global_uniq
  ON tool_policies (role, exposed_name, effect)
  WHERE server_id IS NULL;

-- Every tool call, whoever made it.
--
-- `actor` distinguishes an external MCP client from the dashboard chat agent,
-- which matters because the agent acts AS the logged-in user and both paths
-- must be attributable.
--
-- Arguments are stored as a digest, not verbatim: tool arguments routinely
-- contain customer names, emails and addresses, and an audit log that quietly
-- becomes a second copy of personal data is a liability rather than a control.
CREATE TABLE IF NOT EXISTS audit_log (
  id            BIGSERIAL PRIMARY KEY,
  user_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_email    TEXT,
  api_key_id    TEXT,
  actor         TEXT NOT NULL CHECK (actor IN ('mcp', 'chat')),
  server_id     TEXT,
  server_slug   TEXT,
  tool          TEXT NOT NULL,
  exposed_name  TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  duration_ms   INTEGER NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('success', 'error', 'timeout', 'denied')),
  error_class   TEXT,
  arg_digest    TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_started_idx ON audit_log (started_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_user_idx    ON audit_log (user_id, started_at DESC);

-- Dashboard sessions. Opaque token, hashed, HttpOnly cookie.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_token_idx ON sessions (token_hash);

-- Applied idempotently on every boot, so an existing deployment picks up
-- columns added after it was first installed.
ALTER TABLE tool_catalog ADD COLUMN IF NOT EXISTS previous_description TEXT;
