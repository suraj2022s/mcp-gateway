/**
 * Postgres access.
 *
 * One pool, thin typed query helpers, no ORM. The query surface here is small
 * and the SQL is the clearest statement of what the gateway does to its data,
 * which matters for a walkthrough.
 *
 * Every query is parameterised. There is no string interpolation of user input
 * anywhere in this file.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { log } from '../log.js';
import type { Role } from '../config.js';

const { Pool } = pg;

export type Outcome = 'success' | 'error' | 'timeout' | 'denied';
export type Actor = 'mcp' | 'chat';
export type ServerStatus = 'connected' | 'unreachable' | 'disabled' | 'unknown';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: Role;
  created_at: Date;
}

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export interface UpstreamRow {
  id: string;
  slug: string;
  name: string;
  url: string;
  enabled: boolean;
  credential_header: string | null;
  credential_ciphertext: string | null;
  protocol_era: 'modern' | 'legacy' | null;
  protocol_era_at: Date | null;
  status: ServerStatus;
  status_reason: string | null;
  consecutive_failures: number;
  last_probe_at: Date | null;
  call_timeout_ms: number;
  /**
   * Who runs this server.
   *
   * 'url' means an admin gave us an address and we own nothing behind it.
   * 'image' means an admin gave us a container image and the platform runs it,
   * which makes us responsible for cleaning it up on delete. Everything else
   * about an upstream is identical either way, which is why this is a column
   * rather than a second table.
   */
  source: 'url' | 'image';
  /** The image, when source is 'image'. Null otherwise. */
  image: string | null;
  /** The Helm release that runs it, so teardown need not reconstruct the name. */
  hosted_release: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CatalogRow {
  server_id: string;
  original_name: string;
  exposed_name: string;
  title: string | null;
  description: string | null;
  input_schema: unknown;
  output_schema: unknown;
  annotations: Record<string, unknown> | null;
  definition_sha256: string;
  approved: boolean;
  changed_pending: boolean;
  previous_sha256: string | null;
  previous_description: string | null;
}

export interface PolicyRow {
  id: string;
  role: Role;
  server_id: string | null;
  exposed_name: string | null;
  effect: 'allow' | 'deny';
}

/** A provisioned store. See the `stores` table in schema.sql for the state machine. */
/** Where an upstream came from. See the `source` column in schema.sql. */
export type UpstreamSource = 'url' | 'image';

export interface StoreRow {
  id: string;
  slug: string;
  name: string;
  namespace: string;
  host: string;
  status: 'provisioning' | 'ready' | 'failed' | 'deleting';
  status_reason: string | null;
  owner_user_id: string | null;
  owner_email: string | null;
  upstream_id: string | null;
  started_at: Date;
  created_at: Date;
  updated_at: Date;
}

/** A registered OAuth client. See oauth_clients in schema.sql. */
export interface OAuthClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
  source: 'cimd' | 'dcr' | 'static';
  created_at: Date;
  last_seen_at: Date | null;
}

export interface OAuthCodeRow {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface OAuthTokenRow {
  id: string;
  token_hash: string;
  refresh_hash: string | null;
  client_id: string;
  user_id: string;
  scope: string;
  resource: string;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
  last_used_at: Date | null;
}

export class Db {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 10,
      // Fail fast rather than queue forever behind a dead database; the
      // readiness probe then reports not-ready and the pod leaves the Service.
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });
    this.pool.on('error', (err) => log.error('postgres pool error', { err: err.message }));
  }

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const res = await this.pool.query<T>(sql, params as never[]);
    return res.rows;
  }

  async one<T extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Cheap liveness check used by /readyz. */
  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  /**
   * Apply the schema. Idempotent, so it runs safely on every boot and on every
   * replica; CREATE TABLE IF NOT EXISTS plus an advisory lock means two pods
   * starting together cannot race each other.
   */
  async migrate(): Promise<void> {
    const here = dirname(fileURLToPath(import.meta.url));
    // Resolves whether running from src (tsx) or dist (node).
    const candidates = [join(here, 'schema.sql'), join(here, '..', '..', 'src', 'db', 'schema.sql')];
    let sql: string | undefined;
    for (const p of candidates) {
      try {
        sql = await readFile(p, 'utf8');
        break;
      } catch {
        /* try next */
      }
    }
    if (!sql) throw new Error(`could not find schema.sql (looked in ${candidates.join(', ')})`);

    const client = await this.pool.connect();
    try {
      // Arbitrary but stable lock id, so concurrent replicas serialise here.
      await client.query('SELECT pg_advisory_lock($1)', [874_123_001]);
      /*
       * lock_timeout, so a migration that would block fails instead of waiting.
       *
       * squawk flags every CREATE INDEX in schema.sql for not using
       * CONCURRENTLY, which blocks writes to the table while the index builds.
       * The advice is right and not adoptable here: this applies the whole
       * schema as ONE query, which Postgres wraps in an implicit transaction,
       * and CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
       * Splitting it up would trade the atomicity that makes a two-replica boot
       * safe for a property that matters only in one specific case.
       *
       * That case is real, though: on a first boot the tables are empty and
       * index creation is instant, and on later boots IF NOT EXISTS makes it a
       * no-op -- but adding a NEW index to a table that has grown would block
       * writes for the length of the build, during a rolling deploy, while the
       * previous pod is still serving. The audit log grows without bound, so
       * that day will come.
       *
       * What is adopted is the lock_timeout squawk's own documentation
       * recommends alongside it, and it lives at the top of schema.sql rather
       * than here -- so the safety travels with the schema, a linter can verify
       * it, and there is only one copy of it to keep correct.
       */
      await client.query(sql);
      log.info('schema applied');
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [874_123_001]).catch(() => undefined);
      client.release();
    }
  }

  // ----------------------------------------------------------------- users

  async findUserByEmail(email: string): Promise<UserRow | undefined> {
    return this.one<UserRow>('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  }

  async findUserById(id: string): Promise<UserRow | undefined> {
    return this.one<UserRow>('SELECT * FROM users WHERE id = $1', [id]);
  }

  async listUsers(): Promise<UserRow[]> {
    return this.query<UserRow>('SELECT * FROM users ORDER BY created_at');
  }

  async createUser(email: string, passwordHash: string, role: Role): Promise<UserRow> {
    const row = await this.one<UserRow>(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [randomUUID(), email, passwordHash, role],
    );
    if (!row) throw new Error('failed to create user');
    return row;
  }

  async deleteUser(id: string): Promise<void> {
    await this.query('DELETE FROM users WHERE id = $1', [id]);
  }

  // -------------------------------------------------------------- api keys

  async createApiKey(
    userId: string,
    name: string,
    prefix: string,
    hash: string,
  ): Promise<ApiKeyRow> {
    const row = await this.one<ApiKeyRow>(
      `INSERT INTO api_keys (id, user_id, name, prefix, key_hash)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [randomUUID(), userId, name, prefix, hash],
    );
    if (!row) throw new Error('failed to create api key');
    return row;
  }

  /** Candidates for a presented key, matched on the clear prefix only. */
  async findKeysByPrefix(prefix: string): Promise<ApiKeyRow[]> {
    return this.query<ApiKeyRow>('SELECT * FROM api_keys WHERE prefix = $1', [prefix]);
  }

  async listApiKeys(userId?: string): Promise<(ApiKeyRow & { email: string })[]> {
    const sql = `SELECT k.*, u.email FROM api_keys k JOIN users u ON u.id = k.user_id
                 ${userId ? 'WHERE k.user_id = $1' : ''}
                 ORDER BY k.created_at DESC`;
    return this.query(sql, userId ? [userId] : []);
  }

  async revokeApiKey(id: string): Promise<boolean> {
    const rows = await this.query(
      `UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
      [id],
    );
    return rows.length > 0;
  }

  async touchApiKey(id: string): Promise<void> {
    // Best effort: a failure here must never fail the tool call it belongs to.
    await this.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [id]).catch(
      () => undefined,
    );
  }

  // ------------------------------------------------------------- upstreams

  async listUpstreams(): Promise<UpstreamRow[]> {
    return this.query<UpstreamRow>('SELECT * FROM upstream_servers ORDER BY slug');
  }

  async findUpstream(id: string): Promise<UpstreamRow | undefined> {
    return this.one<UpstreamRow>('SELECT * FROM upstream_servers WHERE id = $1', [id]);
  }

  async findUpstreamBySlug(slug: string): Promise<UpstreamRow | undefined> {
    return this.one<UpstreamRow>('SELECT * FROM upstream_servers WHERE slug = $1', [slug]);
  }

  // ------------------------------------------------------------------- oauth

  async findOAuthClient(clientId: string): Promise<OAuthClientRow | undefined> {
    return this.one<OAuthClientRow>('SELECT * FROM oauth_clients WHERE client_id = $1', [clientId]);
  }

  /**
   * Record a client, refreshing its redirect URIs if it already exists.
   *
   * Upsert rather than insert, because a Client ID Metadata Document is the live
   * source of truth for that client: re-reading it on each authorization is the
   * point of the mechanism, and a cached copy that has gone stale would reject a
   * redirect URI the client legitimately added.
   */
  async upsertOAuthClient(input: {
    clientId: string;
    clientName?: string;
    redirectUris: string[];
    source: 'cimd' | 'dcr' | 'static';
  }): Promise<OAuthClientRow> {
    const row = await this.one<OAuthClientRow>(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, source, last_seen_at)
       VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (client_id) DO UPDATE
         SET client_name   = COALESCE(EXCLUDED.client_name, oauth_clients.client_name),
             redirect_uris = EXCLUDED.redirect_uris,
             last_seen_at  = now()
       RETURNING *`,
      [input.clientId, input.clientName ?? null, input.redirectUris, input.source],
    );
    if (!row) throw new Error('failed to record the oauth client');
    return row;
  }

  async createOAuthCode(input: {
    codeHash: string;
    clientId: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    scope: string;
    resource: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.query(
      `INSERT INTO oauth_codes
         (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        input.codeHash,
        input.clientId,
        input.userId,
        input.redirectUri,
        input.codeChallenge,
        input.scope,
        input.resource,
        input.expiresAt,
      ],
    );
  }

  /**
   * Claim an authorization code, atomically and once.
   *
   * The UPDATE ... WHERE used_at IS NULL ... RETURNING is the whole of the
   * single-use guarantee. Reading the row, checking `used_at` and then writing it
   * would let two simultaneous exchanges both pass the check, which is precisely
   * the code-replay attack PKCE is meant to make useless and this makes
   * impossible. The row is kept rather than deleted so a replay is identifiable
   * as a replay instead of looking like an unknown code.
   */
  async claimOAuthCode(codeHash: string): Promise<OAuthCodeRow | undefined> {
    return this.one<OAuthCodeRow>(
      `UPDATE oauth_codes
          SET used_at = now()
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING *`,
      [codeHash],
    );
  }

  /** For telling "already used" apart from "never existed", in the log only. */
  async findOAuthCode(codeHash: string): Promise<OAuthCodeRow | undefined> {
    return this.one<OAuthCodeRow>('SELECT * FROM oauth_codes WHERE code_hash = $1', [codeHash]);
  }

  async createOAuthToken(input: {
    id: string;
    tokenHash: string;
    refreshHash: string | null;
    clientId: string;
    userId: string;
    scope: string;
    resource: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.query(
      `INSERT INTO oauth_tokens
         (id, token_hash, refresh_hash, client_id, user_id, scope, resource, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        input.id,
        input.tokenHash,
        input.refreshHash,
        input.clientId,
        input.userId,
        input.scope,
        input.resource,
        input.expiresAt,
      ],
    );
  }

  /**
   * Look up an access token and the user it belongs to.
   *
   * Expiry and revocation are in the WHERE clause rather than checked afterwards,
   * so there is no path on which a caller forgets to check them.
   */
  async findOAuthTokenByHash(
    tokenHash: string,
  ): Promise<(OAuthTokenRow & { email: string; role: Role }) | undefined> {
    return this.one<OAuthTokenRow & { email: string; role: Role }>(
      `SELECT t.*, u.email, u.role
         FROM oauth_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1
          AND t.revoked_at IS NULL
          AND t.expires_at > now()`,
      [tokenHash],
    );
  }

  async findOAuthTokenByRefresh(
    refreshHash: string,
  ): Promise<OAuthTokenRow | undefined> {
    return this.one<OAuthTokenRow>(
      `SELECT * FROM oauth_tokens
        WHERE refresh_hash = $1 AND revoked_at IS NULL`,
      [refreshHash],
    );
  }

  async touchOAuthToken(id: string): Promise<void> {
    await this.query('UPDATE oauth_tokens SET last_used_at = now() WHERE id = $1', [id]);
  }

  async revokeOAuthToken(id: string): Promise<void> {
    await this.query('UPDATE oauth_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [id]);
  }

  /** Revoke by either token, so a client can revoke whichever one it holds. */
  async revokeOAuthTokenByHash(hash: string): Promise<boolean> {
    const row = await this.one<{ id: string }>(
      `UPDATE oauth_tokens SET revoked_at = now()
        WHERE (token_hash = $1 OR refresh_hash = $1) AND revoked_at IS NULL
        RETURNING id`,
      [hash],
    );
    return Boolean(row);
  }

  async listOAuthTokensForUser(userId: string): Promise<OAuthTokenRow[]> {
    return this.query<OAuthTokenRow>(
      `SELECT * FROM oauth_tokens
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC`,
      [userId],
    );
  }

  /**
   * Delete spent and expired OAuth rows.
   *
   * Codes and tokens accumulate forever otherwise, and unlike the audit log they
   * have no evidentiary value once dead. Run from the same loop as the health
   * probe rather than as a separate scheduler.
   */
  async pruneOAuth(): Promise<{ codes: number; tokens: number }> {
    const c = await this.query<{ n: string }>(
      `WITH d AS (DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 hour' RETURNING 1)
       SELECT count(*)::text AS n FROM d`,
    );
    const t = await this.query<{ n: string }>(
      `WITH d AS (
         DELETE FROM oauth_tokens
          WHERE (expires_at < now() - interval '7 days')
             OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '7 days')
          RETURNING 1)
       SELECT count(*)::text AS n FROM d`,
    );
    return { codes: Number(c[0]?.n ?? 0), tokens: Number(t[0]?.n ?? 0) };
  }

  // ------------------------------------------------------------------ stores

  async listStores(): Promise<StoreRow[]> {
    return this.query<StoreRow>('SELECT * FROM stores ORDER BY created_at DESC');
  }

  async listStoresByStatus(statuses: StoreRow['status'][]): Promise<StoreRow[]> {
    return this.query<StoreRow>(
      'SELECT * FROM stores WHERE status = ANY($1) ORDER BY started_at',
      [statuses],
    );
  }

  async findStore(id: string): Promise<StoreRow | undefined> {
    return this.one<StoreRow>('SELECT * FROM stores WHERE id = $1', [id]);
  }

  async findStoreBySlug(slug: string): Promise<StoreRow | undefined> {
    return this.one<StoreRow>('SELECT * FROM stores WHERE slug = $1', [slug]);
  }

  async countStoresByOwner(ownerUserId: string): Promise<number> {
    const row = await this.one<{ n: string }>(
      "SELECT count(*)::text AS n FROM stores WHERE owner_user_id = $1 AND status <> 'failed'",
      [ownerUserId],
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Insert a store in `provisioning`.
   *
   * The UNIQUE constraints on slug and namespace are the real guard against two
   * concurrent creates for the same name: checking first and inserting second is
   * a race, so the second insert is left to fail and the API turns that into a
   * 409.
   */
  async createStore(input: {
    slug: string;
    name: string;
    namespace: string;
    host: string;
    ownerUserId: string;
    ownerEmail: string;
  }): Promise<StoreRow> {
    const row = await this.one<StoreRow>(
      `INSERT INTO stores
         (id, slug, name, namespace, host, status, status_reason, owner_user_id, owner_email)
       VALUES ($1,$2,$3,$4,$5,'provisioning','waiting for the Helm release',$6,$7)
       RETURNING *`,
      [
        randomUUID(),
        input.slug,
        input.name,
        input.namespace,
        input.host,
        input.ownerUserId,
        input.ownerEmail,
      ],
    );
    if (!row) throw new Error('failed to create store');
    return row;
  }

  async setStoreStatus(
    id: string,
    status: StoreRow['status'],
    reason: string | null,
  ): Promise<void> {
    await this.query(
      `UPDATE stores SET status = $2, status_reason = $3, updated_at = now()
       WHERE id = $1`,
      [id, status, reason],
    );
  }

  /** Ready, with the upstream it was registered as. Clears any earlier reason. */
  async markStoreReady(id: string, upstreamId: string | null): Promise<void> {
    await this.query(
      `UPDATE stores
          SET status = 'ready', status_reason = NULL, upstream_id = $2, updated_at = now()
        WHERE id = $1`,
      [id, upstreamId],
    );
  }

  async deleteStore(id: string): Promise<void> {
    await this.query('DELETE FROM stores WHERE id = $1', [id]);
  }

  /** Hosted servers currently registered, for the per-deployment ceiling. */
  async countHostedUpstreams(): Promise<number> {
    const row = await this.one<{ n: string }>(
      "SELECT count(*)::text AS n FROM upstream_servers WHERE source = 'image'",
    );
    return Number(row?.n ?? 0);
  }

  async createUpstream(input: {
    slug: string;
    name: string;
    url: string;
    enabled: boolean;
    credentialHeader: string | null;
    credentialCiphertext: string | null;
    callTimeoutMs: number;
    /** 'image' when the platform runs this server itself. Defaults to 'url'. */
    source?: UpstreamSource;
    image?: string | null;
    hostedRelease?: string | null;
  }): Promise<UpstreamRow> {
    const row = await this.one<UpstreamRow>(
      `INSERT INTO upstream_servers
         (id, slug, name, url, enabled, credential_header, credential_ciphertext, call_timeout_ms,
          status, source, image, hosted_release)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $5 THEN 'unknown' ELSE 'disabled' END, $9,$10,$11)
       RETURNING *`,
      [
        randomUUID(),
        input.slug,
        input.name,
        input.url,
        input.enabled,
        input.credentialHeader,
        input.credentialCiphertext,
        input.callTimeoutMs,
        input.source ?? 'url',
        input.image ?? null,
        input.hostedRelease ?? null,
      ],
    );
    if (!row) throw new Error('failed to create upstream');
    return row;
  }

  /**
   * Partial update. `credentialCiphertext` is only written when the caller
   * explicitly supplies it, so an edit that does not mention the credential
   * leaves the existing one intact rather than clearing it.
   */
  async updateUpstream(
    id: string,
    patch: {
      name?: string;
      url?: string;
      enabled?: boolean;
      credentialHeader?: string | null;
      credentialCiphertext?: string | null;
      callTimeoutMs?: number;
    },
  ): Promise<UpstreamRow | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (frag: string, value: unknown) => {
      params.push(value);
      sets.push(`${frag} = $${params.length}`);
    };
    if (patch.name !== undefined) add('name', patch.name);
    if (patch.url !== undefined) add('url', patch.url);
    if (patch.enabled !== undefined) {
      add('enabled', patch.enabled);
      // Reset health bookkeeping on a toggle so a server re-enabled after an
      // outage is probed fresh instead of inheriting a stale failure count.
      sets.push(`status = CASE WHEN ${params.length ? `$${params.length}` : 'TRUE'} THEN 'unknown' ELSE 'disabled' END`);
      sets.push('consecutive_failures = 0');
      sets.push('status_reason = NULL');
    }
    if (patch.credentialHeader !== undefined) add('credential_header', patch.credentialHeader);
    if (patch.credentialCiphertext !== undefined)
      add('credential_ciphertext', patch.credentialCiphertext);
    if (patch.callTimeoutMs !== undefined) add('call_timeout_ms', patch.callTimeoutMs);

    if (sets.length === 0) return this.findUpstream(id);

    sets.push('updated_at = now()');
    params.push(id);
    return this.one<UpstreamRow>(
      `UPDATE upstream_servers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
  }

  async deleteUpstream(id: string): Promise<void> {
    await this.query('DELETE FROM upstream_servers WHERE id = $1', [id]);
  }

  async recordProtocolEra(id: string, era: 'modern' | 'legacy'): Promise<void> {
    await this.query(
      'UPDATE upstream_servers SET protocol_era = $2, protocol_era_at = now() WHERE id = $1',
      [id, era],
    );
  }

  async recordHealth(
    id: string,
    status: ServerStatus,
    reason: string | null,
    consecutiveFailures: number,
  ): Promise<void> {
    await this.query(
      `UPDATE upstream_servers
          SET status = $2, status_reason = $3, consecutive_failures = $4, last_probe_at = now()
        WHERE id = $1`,
      [id, status, reason, consecutiveFailures],
    );
  }

  // --------------------------------------------------------------- catalog

  async listCatalog(): Promise<(CatalogRow & { slug: string; enabled: boolean })[]> {
    return this.query(
      `SELECT c.*, s.slug, s.enabled
         FROM tool_catalog c JOIN upstream_servers s ON s.id = c.server_id
        ORDER BY c.exposed_name`,
    );
  }

  async listCatalogForServer(serverId: string): Promise<CatalogRow[]> {
    return this.query<CatalogRow>(
      'SELECT * FROM tool_catalog WHERE server_id = $1 ORDER BY original_name',
      [serverId],
    );
  }

  /**
   * Replace a server's catalog with what was just discovered.
   *
   * Runs in one transaction so tools/list never observes a half-written
   * catalog. Tools that have vanished upstream are removed; tools whose
   * definition changed keep their row but are flagged for re-approval.
   */
  async replaceCatalog(
    serverId: string,
    tools: {
      originalName: string;
      exposedName: string;
      title: string | undefined;
      description: string | undefined;
      inputSchema: unknown;
      outputSchema: unknown;
      annotations: Record<string, unknown> | undefined;
      hash: string;
    }[],
  ): Promise<{ added: number; changed: number; removed: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ original_name: string; definition_sha256: string }>(
        'SELECT original_name, definition_sha256 FROM tool_catalog WHERE server_id = $1',
        [serverId],
      );
      const before = new Map(existing.rows.map((r) => [r.original_name, r.definition_sha256]));

      let added = 0;
      let changed = 0;
      for (const t of tools) {
        const prev = before.get(t.originalName);
        if (prev === undefined) added++;
        else if (prev !== t.hash) changed++;

        await client.query(
          `INSERT INTO tool_catalog
             (server_id, original_name, exposed_name, title, description, input_schema,
              output_schema, annotations, definition_sha256, approved, changed_pending,
              previous_sha256, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, TRUE, FALSE, NULL, now())
           ON CONFLICT (server_id, original_name) DO UPDATE SET
             exposed_name      = EXCLUDED.exposed_name,
             title             = EXCLUDED.title,
             description       = EXCLUDED.description,
             input_schema      = EXCLUDED.input_schema,
             output_schema     = EXCLUDED.output_schema,
             annotations       = EXCLUDED.annotations,
             definition_sha256 = EXCLUDED.definition_sha256,
             -- A changed definition is withheld until an admin re-approves it.
             changed_pending   = (tool_catalog.definition_sha256 <> EXCLUDED.definition_sha256),
             previous_sha256   = CASE
                                   WHEN tool_catalog.definition_sha256 <> EXCLUDED.definition_sha256
                                   THEN tool_catalog.definition_sha256
                                   ELSE tool_catalog.previous_sha256
                                 END,
             -- Keep the text that was approved, so a reviewer has a baseline.
             previous_description = CASE
                                   WHEN tool_catalog.definition_sha256 <> EXCLUDED.definition_sha256
                                   THEN tool_catalog.description
                                   ELSE tool_catalog.previous_description
                                 END,
             updated_at        = now()`,
          [
            serverId,
            t.originalName,
            t.exposedName,
            t.title ?? null,
            t.description ?? null,
            JSON.stringify(t.inputSchema ?? {}),
            t.outputSchema === undefined ? null : JSON.stringify(t.outputSchema),
            t.annotations === undefined ? null : JSON.stringify(t.annotations),
            t.hash,
          ],
        );
      }

      const names = tools.map((t) => t.originalName);
      const removedRes = await client.query(
        `DELETE FROM tool_catalog
          WHERE server_id = $1 AND NOT (original_name = ANY($2::text[])) RETURNING original_name`,
        [serverId, names],
      );

      await client.query('COMMIT');
      return { added, changed, removed: removedRes.rowCount ?? 0 };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async approveTool(serverId: string, originalName: string): Promise<boolean> {
    const rows = await this.query(
      `UPDATE tool_catalog
          SET changed_pending = FALSE, approved = TRUE,
              previous_sha256 = NULL, previous_description = NULL
        WHERE server_id = $1 AND original_name = $2 RETURNING original_name`,
      [serverId, originalName],
    );
    return rows.length > 0;
  }

  // -------------------------------------------------------------- policies

  async listPolicies(): Promise<PolicyRow[]> {
    return this.query<PolicyRow>('SELECT * FROM tool_policies ORDER BY role, effect');
  }

  /**
   * Insert a global policy rule unless an identical one is already there.
   *
   * Separate from createPolicy because the seeders run concurrently: both the
   * boot path and the catalogue-change handler call denyHazardousTools(), and a
   * read-then-write check cannot make that safe. This leans on the partial
   * unique index instead, so the database settles it. Returns whether a row was
   * actually inserted, which is what makes the log honest about what changed.
   */
  async ensureGlobalPolicy(
    role: 'admin' | 'member',
    exposedName: string,
    effect: 'allow' | 'deny',
  ): Promise<boolean> {
    const row = await this.one<{ id: string }>(
      `INSERT INTO tool_policies (id, role, server_id, exposed_name, effect)
       VALUES ($1, $2, NULL, $3, $4)
       ON CONFLICT (role, exposed_name, effect) WHERE server_id IS NULL
       DO NOTHING
       RETURNING id`,
      [randomUUID(), role, exposedName, effect],
    );
    return Boolean(row);
  }

  async createPolicy(
    role: Role,
    serverId: string | null,
    exposedName: string | null,
    effect: 'allow' | 'deny',
  ): Promise<PolicyRow> {
    const row = await this.one<PolicyRow>(
      `INSERT INTO tool_policies (id, role, server_id, exposed_name, effect)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [randomUUID(), role, serverId, exposedName, effect],
    );
    if (!row) throw new Error('failed to create policy');
    return row;
  }

  async deletePolicy(id: string): Promise<void> {
    await this.query('DELETE FROM tool_policies WHERE id = $1', [id]);
  }

  // ----------------------------------------------------------------- audit

  async writeAudit(entry: {
    userId: string | null;
    userEmail: string | null;
    apiKeyId: string | null;
    actor: Actor;
    serverId: string | null;
    serverSlug: string | null;
    tool: string;
    exposedName: string | null;
    startedAt: Date;
    durationMs: number;
    outcome: Outcome;
    errorClass: string | null;
    argDigest: string | null;
  }): Promise<void> {
    // Audit writes must not break the call they describe, but a silent failure
    // would be worse than a noisy one, so it is logged at error level.
    try {
      await this.query(
        `INSERT INTO audit_log
           (user_id, user_email, api_key_id, actor, server_id, server_slug, tool, exposed_name,
            started_at, duration_ms, outcome, error_class, arg_digest)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          entry.userId,
          entry.userEmail,
          entry.apiKeyId,
          entry.actor,
          entry.serverId,
          entry.serverSlug,
          entry.tool,
          entry.exposedName,
          entry.startedAt,
          entry.durationMs,
          entry.outcome,
          entry.errorClass,
          entry.argDigest,
        ],
      );
    } catch (err) {
      log.error('AUDIT WRITE FAILED', {
        err: (err as Error).message,
        tool: entry.tool,
        outcome: entry.outcome,
      });
    }
  }

  async listAudit(opts: { userId?: string; limit: number; offset: number }): Promise<unknown[]> {
    const sql = `SELECT * FROM audit_log ${opts.userId ? 'WHERE user_id = $3' : ''}
                 ORDER BY started_at DESC LIMIT $1 OFFSET $2`;
    const params: unknown[] = [opts.limit, opts.offset];
    if (opts.userId) params.push(opts.userId);
    return this.query(sql, params);
  }

  // -------------------------------------------------------------- sessions

  async createSession(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.query(
      'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)',
      [randomUUID(), userId, tokenHash, expiresAt],
    );
  }

  async findSession(tokenHash: string): Promise<(UserRow & { session_id: string }) | undefined> {
    return this.one(
      `SELECT u.*, s.id AS session_id
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash],
    );
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  async pruneSessions(): Promise<void> {
    await this.query('DELETE FROM sessions WHERE expires_at < now()').catch(() => undefined);
  }
}
