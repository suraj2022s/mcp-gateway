/**
 * API keys for the MCP endpoint.
 *
 * The one thing this view must get right: a new key's plaintext exists for
 * exactly one response and is never stored, so it is shown once, prominently,
 * with a copy button and an explicit warning. Everything else about a key is
 * metadata.
 *
 * It also carries the client setup snippets, because "add one gateway URL and
 * my key to an MCP client" is a user story, and a member should not have to
 * read the README to do it.
 */

import { useState } from 'react';
import { api, type ApiKey, type Member, type Principal } from '../api.ts';
import { Banner, ConfirmButton, CopyButton, Spinner, useAsync, when } from '../ui.tsx';

export function Keys({ me }: { me: Principal }) {
  const isAdmin = me.role === 'admin';
  const keys = useAsync(() => api.keys(), []);
  // Admins can mint a key for someone else, so they need the member list.
  const members = useAsync<{ members: Member[] } | undefined>(
    () => (isAdmin ? api.members() : Promise.resolve(undefined)),
    [isAdmin],
  );

  const [name, setName] = useState('my-laptop');
  const [forUser, setForUser] = useState('');
  const [fresh, setFresh] = useState<{ key: string; name: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  /** The URL a client should be pointed at. Taken from the browser, so it is
   *  whatever host the user actually reached the dashboard on. */
  const mcpUrl = `${window.location.origin}/mcp`;

  async function create(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const created = await api.createKey(name.trim() || 'default', forUser || undefined);
      setFresh({ key: created.key, name: created.name });
      keys.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {keys.error && <Banner kind="error">{keys.error}</Banner>}

      {fresh && (
        <div className="panel" style={{ borderColor: 'var(--accent)' }}>
          <h3 style={{ marginTop: 0 }}>Your new key: {fresh.name}</h3>
          <Banner kind="warn">
            This is the only time this key will ever be shown. The gateway stores only a hash of it,
            so it cannot be recovered. Copy it now.
          </Banner>
          <pre className="snippet">{fresh.key}</pre>
          <div className="row" style={{ marginTop: 10 }}>
            <CopyButton value={fresh.key} label="Copy key" />
            <button type="button" onClick={() => setFresh(undefined)}>
              I have saved it
            </button>
          </div>

          <h4 style={{ marginBottom: 4 }}>Connect Claude Code</h4>
          <pre className="snippet">{`claude mcp add --transport http urumi ${mcpUrl} \\
  --header "Authorization: Bearer ${fresh.key}"`}</pre>
          <CopyButton
            value={`claude mcp add --transport http urumi ${mcpUrl} --header "Authorization: Bearer ${fresh.key}"`}
            label="Copy command"
          />

          <h4 style={{ marginBottom: 4 }}>Connect Cursor</h4>
          <p className="muted small" style={{ margin: '0 0 4px' }}>
            Add this to <span className="mono">.cursor/mcp.json</span>:
          </p>
          <pre className="snippet">{JSON.stringify(
            { mcpServers: { urumi: { url: mcpUrl, headers: { Authorization: `Bearer ${fresh.key}` } } } },
            null,
            2,
          )}</pre>

          <h4 style={{ marginBottom: 4 }}>Try it with MCP Inspector</h4>
          <pre className="snippet">{`npx @modelcontextprotocol/inspector --cli ${mcpUrl} \\
  --transport http --header "Authorization: Bearer ${fresh.key}" \\
  --method tools/list`}</pre>
          <p className="muted small" style={{ marginBottom: 0 }}>
            One URL and one key gets you every tool from every enabled server. You never need the
            upstream servers&apos; own credentials, and you cannot read them.
          </p>
        </div>
      )}

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Generate a key</h3>
        <div className="field-row">
          <div className="field">
            <label htmlFor="keyname">Label</label>
            <input id="keyname" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-laptop" />
            <p className="muted small" style={{ margin: '4px 0 0' }}>
              For your own reference. A key per client makes it possible to revoke just one.
            </p>
          </div>
          {isAdmin && (
            <div className="field">
              <label htmlFor="foruser">Owner</label>
              <select id="foruser" value={forUser} onChange={(e) => setForUser(e.target.value)}>
                <option value="">Me ({me.userEmail})</option>
                {members.data?.members
                  .filter((m) => m.id !== me.userId)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.email} ({m.role})
                    </option>
                  ))}
              </select>
              <p className="muted small" style={{ margin: '4px 0 0' }}>
                Only an admin can mint a key for another member.
              </p>
            </div>
          )}
        </div>
        <button type="button" className="primary" onClick={() => void create()} disabled={busy}>
          {busy ? 'Generating…' : 'Generate key'}
        </button>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>
          {isAdmin ? 'All keys' : 'Your keys'}
        </h3>
        {keys.loading && <Spinner />}
        {keys.data?.keys.length === 0 && <p className="muted">No keys yet.</p>}
        {keys.data && keys.data.keys.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Label</th>
                {isAdmin && <th>Owner</th>}
                <th>Prefix</th>
                <th>Created</th>
                <th>Last used</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.data.keys.map((k: ApiKey) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  {isAdmin && <td>{k.email}</td>}
                  <td className="mono small">{k.prefix}…</td>
                  <td className="small">{when(k.createdAt)}</td>
                  <td className="small">{when(k.lastUsedAt)}</td>
                  <td>
                    {k.revokedAt ? (
                      <span className="pill off">revoked</span>
                    ) : (
                      <span className="pill ok">active</span>
                    )}
                  </td>
                  <td>
                    {!k.revokedAt && (
                      <ConfirmButton
                        confirmLabel="Revoke now"
                        onConfirm={() => {
                          void api
                            .revokeKey(k.id)
                            .then(() => keys.reload())
                            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
                        }}
                      >
                        Revoke
                      </ConfirmButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small" style={{ marginBottom: 0 }}>
          Revocation takes effect on the very next call: the gateway reads the revoked state from the
          database on every request and caches no decision.
        </p>
      </div>
    </>
  );
}
