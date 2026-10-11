/**
 * Registered upstream MCP servers.
 *
 * The landing view, and the one the demo leans on: it has to show status
 * changing when an upstream dies and tools disappearing when one is disabled,
 * both without a manual refresh. Hence the poll.
 *
 * Admin controls are hidden from members here, but that hiding is cosmetic.
 * The gateway rejects the same calls with 403 regardless of what this renders,
 * which is where the actual enforcement lives. Hiding a button is a courtesy to
 * the user, not a security boundary.
 */

import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type Principal, type UpstreamServer } from '../api.ts';
import { Banner, ConfirmButton, Spinner, StatusPill, when } from '../ui.tsx';

/** How often to re-read server status while this view is open. */
const POLL_MS = 10_000;

export function Servers({ me }: { me: Principal }) {
  const isAdmin = me.role === 'admin';
  const [servers, setServers] = useState<UpstreamServer[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showAdd, setShowAdd] = useState(false);
  const [busy, setBusy] = useState<string | undefined>();
  const mounted = useRef(true);

  async function refresh(): Promise<void> {
    try {
      const { servers: s } = await api.servers();
      if (!mounted.current) return;
      setServers(s);
      setError(undefined);
    } catch (e) {
      if (!mounted.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    // Poll so that killing an upstream pod, or disabling a server, shows up on
    // screen during the demo without anyone touching the keyboard. The interval
    // is cleared on unmount so a background tab is not polling forever.
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, []);

  async function act(id: string, fn: () => Promise<unknown>, done: string): Promise<void> {
    setBusy(id);
    setNotice(undefined);
    try {
      await fn();
      setNotice(done);
      await refresh();
    } catch (e) {
      const msg = e instanceof ApiError && e.status === 403
        ? 'The gateway refused that: it requires the admin role.'
        : e instanceof Error ? e.message : String(e);
      setError(msg);
    } finally {
      setBusy(undefined);
    }
  }

  if (!servers && !error) return <Spinner label="Reading the server registry…" />;

  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {notice && <Banner kind="info">{notice}</Banner>}

      {isAdmin && (
        <div className="row" style={{ marginBottom: 14 }}>
          <button type="button" className="primary" onClick={() => setShowAdd((v) => !v)}>
            {showAdd ? 'Cancel' : 'Add server'}
          </button>
          <span className="muted small">
            Status refreshes every {POLL_MS / 1000} seconds.
          </span>
        </div>
      )}

      {showAdd && isAdmin && (
        <AddServerForm
          onDone={async (msg) => {
            setShowAdd(false);
            setNotice(msg);
            await refresh();
          }}
          onError={setError}
        />
      )}

      {servers?.length === 0 && (
        <div className="panel">
          <p style={{ marginTop: 0 }}>No upstream servers are registered yet.</p>
          <p className="muted small" style={{ marginBottom: 0 }}>
            {isAdmin
              ? 'Use “Add server” above. An in-cluster server is registered by its Kubernetes Service URL, for example http://store-a-store-woo-mcp.store-a.svc.cluster.local:3000/mcp'
              : 'An admin needs to register one before any tools are available.'}
          </p>
        </div>
      )}

      {servers?.map((s) => (
        <section className="server" key={s.id}>
          <div className="server-head spread">
            <div style={{ minWidth: 0 }}>
              <div className="row">
                <span className="server-title">{s.name}</span>
                <span className="pill neutral">{s.slug}</span>
                <StatusPill status={s.status} />
                {s.credential?.set && (
                  <span className="pill off" title="A credential is configured. Its value is never sent to the browser.">
                    credential {s.credential.hint ?? 'set'}
                  </span>
                )}
              </div>
              {/* Admin-only: a member has no business seeing upstream URLs. */}
              {s.url && <div className="server-url">{s.url}</div>}
              {s.status === 'unreachable' && s.statusReason && (
                <div className="small" style={{ color: 'var(--red)', marginTop: 5 }}>
                  {s.statusReason}
                </div>
              )}
              <div className="server-meta">
                <span>
                  tools: <strong>{s.toolCount}</strong>
                </span>
                <span>
                  protocol:{' '}
                  <strong>
                    {s.protocolEra === 'modern'
                      ? '2026-07-28'
                      : s.protocolEra === 'legacy'
                        ? '2025-era'
                        : 'not yet known'}
                  </strong>
                </span>
                {s.callTimeoutMs !== undefined && <span>timeout: {s.callTimeoutMs} ms</span>}
                {s.lastProbeAt !== undefined && <span>last probe: {when(s.lastProbeAt)}</span>}
              </div>
            </div>

            <div className="row" style={{ flexShrink: 0 }}>
              <button
                type="button"
                onClick={() => setExpanded((e) => ({ ...e, [s.id]: !e[s.id] }))}
                aria-expanded={Boolean(expanded[s.id])}
              >
                {expanded[s.id] ? 'Hide tools' : `Show ${s.toolCount} tools`}
              </button>
              {isAdmin && (
                <>
                  <button
                    type="button"
                    disabled={busy === s.id}
                    onClick={() =>
                      void act(
                        s.id,
                        () => api.patchServer(s.id, { enabled: !s.enabled }),
                        s.enabled
                          ? `Disabled ${s.slug}. Its tools are now hidden and calls to them are refused.`
                          : `Enabled ${s.slug}.`,
                      )
                    }
                  >
                    {s.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <ConfirmButton
                    confirmLabel={`Remove ${s.slug}`}
                    onConfirm={() =>
                      void act(s.id, () => api.deleteServer(s.id), `Removed ${s.slug}.`)
                    }
                  >
                    Remove
                  </ConfirmButton>
                </>
              )}
            </div>
          </div>

          {expanded[s.id] && (
            <div className="tools">
              {s.tools.length === 0 && (
                <p className="muted small" style={{ margin: 0 }}>
                  No tools discovered. If the server is Connected this usually means it exposes none.
                </p>
              )}
              {s.tools.map((t) => (
                <div className="tool" key={t.exposedName}>
                  <div className="row">
                    <span className="tool-name mono">{t.exposedName}</span>
                    {t.annotations?.readOnlyHint === true && <span className="pill ok">read-only</span>}
                    {t.annotations?.destructiveHint === true && (
                      <span className="pill bad">consequential</span>
                    )}
                    {t.changedPending && <span className="pill warn">definition changed</span>}
                  </div>
                  {t.description && <div className="tool-desc">{t.description}</div>}
                  {t.changedPending && (
                    <div className="small" style={{ marginTop: 6 }}>
                      <span style={{ color: 'var(--amber)' }}>
                        This server changed the tool&apos;s definition after it was approved, so the tool is
                        withheld until an admin re-approves it. That is the defence against a server
                        earning trust and then rewriting its descriptions to steer the model.
                      </span>
                      {/*
                        The actual before and after. Without this the Approve
                        button was a blind click on text with no baseline, which
                        is not a review. A description is precisely the field an
                        attacker rewrites, so it is the one worth showing.
                      */}
                      {(() => {
                        const diff = s.changed?.find((c) => c.originalName === t.originalName);
                        if (!diff) return null;
                        return (
                          <div style={{ marginTop: 8 }}>
                            <div className="muted small">Previously approved:</div>
                            <pre className="snippet">{diff.previousDescription ?? '(no description)'}</pre>
                            <div className="muted small" style={{ marginTop: 6 }}>Now claims:</div>
                            <pre className="snippet">{diff.currentDescription ?? '(no description)'}</pre>
                          </div>
                        );
                      })()}
                      {isAdmin && (
                        <div style={{ marginTop: 6 }}>
                          <button
                            type="button"
                            onClick={() =>
                              void act(
                                s.id,
                                () => api.approveTool(s.id, t.originalName),
                                `Re-approved ${t.exposedName}.`,
                              )
                            }
                          >
                            Approve new definition
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
    </>
  );
}

function AddServerForm({
  onDone,
  onError,
}: {
  onDone: (msg: string) => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [header, setHeader] = useState('Authorization');
  const [credential, setCredential] = useState('');
  const [timeout, setTimeoutMs] = useState('30000');
  const [saving, setSaving] = useState(false);

  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        api
          .addServer({
            slug: slug.trim(),
            name: name.trim(),
            url: url.trim(),
            ...(credential ? { credentialHeader: header.trim() || 'Authorization', credential } : {}),
            callTimeoutMs: Number(timeout) || 30000,
          })
          .then(() => onDone(`Registered ${slug}. It is being probed now.`))
          .catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)))
          .finally(() => setSaving(false));
      }}
    >
      <h3 style={{ marginTop: 0 }}>Add an upstream MCP server</h3>

      <div className="field-row">
        <div className="field">
          <label htmlFor="slug">Slug</label>
          <input
            id="slug"
            required
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="woo"
            pattern="[a-z][a-z0-9-]{1,19}"
            title="2–20 characters, lowercase letters, digits and hyphens, starting with a letter"
          />
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            Namespaces this server&apos;s tools as <span className="mono">slug__tool</span>. Underscores
            are not allowed, which is what makes the first <span className="mono">__</span> an
            unambiguous separator. Immutable once set.
          </p>
        </div>
        <div className="field">
          <label htmlFor="name">Display name</label>
          <input id="name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="WooCommerce (store-a)" />
        </div>
      </div>

      <div className="field">
        <label htmlFor="url">MCP endpoint URL</label>
        <input
          id="url"
          required
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="http://store-a-store-woo-mcp.store-a.svc.cluster.local:3000/mcp"
        />
        <p className="muted small" style={{ margin: '4px 0 0' }}>
          In-cluster Service names are allowed; external servers must use HTTPS. Private addresses,
          loopback and cloud metadata endpoints are refused.
        </p>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="header">Credential header</label>
          <input id="header" value={header} onChange={(e) => setHeader(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="credential">Credential (optional)</label>
          <input
            id="credential"
            type="password"
            value={credential}
            onChange={(e) => setCredential(e.target.value)}
            placeholder="bearer token or header value"
            autoComplete="off"
          />
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            Encrypted at rest and injected server-side. It is write-only: nothing can read it back,
            including this page.
          </p>
        </div>
        <div className="field">
          <label htmlFor="timeout">Call timeout (ms)</label>
          <input id="timeout" type="number" min={1000} max={120000} value={timeout} onChange={(e) => setTimeoutMs(e.target.value)} />
        </div>
      </div>

      <button type="submit" className="primary" disabled={saving}>
        {saving ? 'Registering…' : 'Register server'}
      </button>
    </form>
  );
}
