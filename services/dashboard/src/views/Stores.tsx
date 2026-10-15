/**
 * Provisioned stores. Admin only for writes, visible to everyone.
 *
 * The brief asks for a list with status (Provisioning / Ready / Failed), URL and
 * created time, and for several stores to be provisionable at once. So this view
 * polls: a store takes a minute or two to come up, and a page that needed a
 * manual refresh to notice would make a working system look broken.
 *
 * It deliberately shows the TOOL PREFIX next to each store. That is the thing a
 * reader most needs in order to use the chat agent or an MCP client against a
 * specific store, and it makes the naming scheme concrete rather than something
 * explained in a document.
 */

import { useEffect, useState } from 'react';
import { api, ApiError, type Principal, type Store } from '../api.ts';
import { Banner, ConfirmButton, Spinner, when } from '../ui.tsx';

/** Poll while anything is mid-transition; idle otherwise. */
const BUSY_MS = 4000;
const IDLE_MS = 15000;

function StorePill({ status }: { status: Store['status'] }) {
  const tone =
    status === 'ready'
      ? 'ok'
      : status === 'failed'
        ? 'bad'
        : status === 'deleting'
          ? 'warn'
          : 'warn';
  const label =
    status === 'provisioning'
      ? 'Provisioning'
      : status === 'ready'
        ? 'Ready'
        : status === 'failed'
          ? 'Failed'
          : 'Deleting';
  return <span className={`pill ${tone}`}>{label}</span>;
}

export function Stores({ me }: { me: Principal }) {
  const [stores, setStores] = useState<Store[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [unavailable, setUnavailable] = useState<string | undefined>();

  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const isAdmin = me.role === 'admin';

  // One effect, re-armed after each load, so the interval follows whether
  // anything is actually in flight rather than polling hard forever.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const res = await api.stores();
        if (cancelled) return;
        setStores(res.stores);
        setUnavailable(undefined);
        const moving = res.stores.some(
          (s) => s.status === 'provisioning' || s.status === 'deleting',
        );
        timer = setTimeout(tick, moving ? BUSY_MS : IDLE_MS);
      } catch (err) {
        if (cancelled) return;
        // 501 is the documented answer when provisioning is not enabled in this
        // deployment. Shown as an explanation rather than an error, because
        // nothing is broken.
        if (err instanceof ApiError && err.status === 501) {
          setUnavailable(err.message);
          setStores([]);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
        timer = setTimeout(tick, IDLE_MS);
      }
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const refresh = () => {
    void api
      .stores()
      .then((r) => setStores(r.stores))
      .catch(() => undefined);
  };

  if (unavailable) {
    return (
      <Banner kind="info">
        {unavailable}
      </Banner>
    );
  }

  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {notice && <Banner kind="info">{notice}</Banner>}

      {isAdmin && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Create a store</h3>
          <p className="muted" style={{ marginTop: 0 }}>
            Each store is a Helm release of the same chart that installs the first one, in its own
            namespace with its own database, Secrets, volumes and Ingress host. Its MCP server is
            registered automatically, and its tools appear prefixed with the slug.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setBusy(true);
              setError(undefined);
              setNotice(undefined);
              api
                .createStore(slug.trim().toLowerCase(), name.trim() || undefined)
                .then((res) => {
                  setNotice(
                    `Provisioning ${res.store.slug}. It will show as Ready in a minute or two; ` +
                      `its tools will be ${res.store.toolPrefix}…`,
                  );
                  setSlug('');
                  setName('');
                  refresh();
                })
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setBusy(false));
            }}
          >
            <div className="row">
              <label>
                Slug
                <input
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="bee"
                  required
                  minLength={2}
                  maxLength={20}
                  // Mirrors the server's grammar so the mistake is caught in the
                  // form. No underscores: the first '__' in a tool name is the
                  // separator between the store and the tool.
                  pattern="[a-z][a-z0-9-]{1,19}"
                  title="2 to 20 characters: lowercase letters, digits and hyphens, starting with a letter. No underscores."
                />
              </label>
              <label>
                Name (optional)
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Bee Boutique"
                  maxLength={100}
                />
              </label>
              <button type="submit" disabled={busy || slug.trim().length < 2}>
                {busy ? 'Creating…' : 'Create store'}
              </button>
            </div>
          </form>
          <p className="muted" style={{ marginBottom: 0 }}>
            The slug becomes the namespace, the Helm release, the hostname and the tool prefix, so
            it cannot be changed later: renaming a store would rename every tool an agent has
            already learned.
          </p>
        </div>
      )}

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Stores</h3>
        {!stores ? (
          <Spinner label="Loading stores…" />
        ) : stores.length === 0 ? (
          <p className="muted">
            No stores provisioned yet.{' '}
            {isAdmin ? 'Create one above.' : 'An admin can create one.'}
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Store</th>
                <th>Status</th>
                <th>URL</th>
                <th>Tools</th>
                <th>Created</th>
                {isAdmin && <th />}
              </tr>
            </thead>
            <tbody>
              {stores.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.name}</strong>
                    <div className="muted mono">{s.namespace}</div>
                  </td>
                  <td>
                    <StorePill status={s.status} />
                    {s.statusReason && (
                      // The reason is the whole value of a Failed state: a
                      // provisioning timeout, a stuck namespace and a bad chart
                      // value are different problems with different fixes.
                      <div className="muted" style={{ maxWidth: '34ch' }}>
                        {s.statusReason}
                      </div>
                    )}
                  </td>
                  <td>
                    {s.status === 'ready' ? (
                      <a href={s.url} target="_blank" rel="noreferrer">
                        {s.host}
                      </a>
                    ) : (
                      <span className="muted mono">{s.host}</span>
                    )}
                  </td>
                  <td className="mono">{s.toolPrefix}…</td>
                  <td className="muted">{when(s.createdAt)}</td>
                  {isAdmin && (
                    <td>
                      {s.status !== 'deleting' && (
                        <ConfirmButton
                          confirmLabel="Delete everything?"
                          // void: the chain below catches, and onConfirm is
                          // typed to return void. See the note in ui.tsx.
                          onConfirm={() => {
                            void api
                              .deleteStore(s.id)
                              .then(() => {
                                setNotice(
                                  `Deleting ${s.slug}: its namespace, volumes, Secrets and MCP ` +
                                    `registration all go.`,
                                );
                                refresh();
                              })
                              .catch((err) =>
                                setError(err instanceof Error ? err.message : String(err)),
                              );
                          }}
                        >
                          Delete
                        </ConfirmButton>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
