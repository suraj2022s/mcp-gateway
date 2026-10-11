/**
 * Members and per-role tool permissions. Admin only.
 *
 * The permissions panel makes the policy semantics visible rather than leaving
 * them to a document, because "deny wins" and "no rule means allowed" are the
 * sort of thing an operator gets wrong once and then distrusts forever.
 */

import { useState } from 'react';
import { api, type Member, type Policy, type Principal, type Role } from '../api.ts';
import { Banner, ConfirmButton, Spinner, useAsync, when } from '../ui.tsx';

export function Team({ me }: { me: Principal }) {
  const members = useAsync(() => api.members(), []);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [busy, setBusy] = useState(false);

  return (
    <>
      {error && <Banner kind="error">{error}</Banner>}
      {notice && <Banner kind="info">{notice}</Banner>}

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Invite a member</h3>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(undefined);
            api
              .addMember(email.trim(), password, role)
              .then((m) => {
                setNotice(`Invited ${m.email} as ${m.role}. They can sign in and issue their own key.`);
                setEmail('');
                setPassword('');
                members.reload();
              })
              .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(false));
          }}
        >
          <div className="field-row">
            <div className="field">
              <label htmlFor="m-email">Email</label>
              <input id="m-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="m-pass">Initial password</label>
              <input
                id="m-pass"
                type="password"
                required
                minLength={12}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
              <p className="muted small" style={{ margin: '4px 0 0' }}>
                At least 12 characters. Stored as a scrypt hash.
              </p>
            </div>
            <div className="field">
              <label htmlFor="m-role">Role</label>
              <select id="m-role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                <option value="member">member — read-only tools by default</option>
                <option value="admin">admin — manages servers and members</option>
              </select>
            </div>
          </div>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Inviting…' : 'Invite'}
          </button>
        </form>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Members</h3>
        {members.loading && <Spinner />}
        {members.error && <Banner kind="error">{members.error}</Banner>}
        {members.data && (
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>Joined</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {members.data.members.map((m: Member) => (
                <tr key={m.id}>
                  <td>{m.email}</td>
                  <td>
                    <span className={`pill ${m.role === 'admin' ? 'neutral' : 'off'}`}>{m.role}</span>
                  </td>
                  <td className="small">{when(m.createdAt)}</td>
                  <td>
                    {/* Removing your own account would lock you out, so it is
                        not offered. The gateway refuses it as well. */}
                    {m.id !== me.userId && (
                      <ConfirmButton
                        confirmLabel={`Remove ${m.email}`}
                        onConfirm={() => {
                          void api
                            .deleteMember(m.id)
                            .then(() => {
                              setNotice(`Removed ${m.email}. Their keys are deleted with them.`);
                              members.reload();
                            })
                            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
                        }}
                      >
                        Remove
                      </ConfirmButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <Permissions onError={setError} onNotice={setNotice} />
    </>
  );
}

function Permissions({
  onError,
  onNotice,
}: {
  onError: (m: string) => void;
  onNotice: (m: string) => void;
}) {
  const policies = useAsync(() => api.policies(), []);
  const servers = useAsync(() => api.servers(), []);
  const [role, setRole] = useState<Role>('member');
  const [target, setTarget] = useState('');
  const [effect, setEffect] = useState<'allow' | 'deny'>('deny');

  const tools = (servers.data?.servers ?? []).flatMap((s) =>
    s.tools.map((t) => ({ exposedName: t.exposedName, slug: s.slug })),
  );

  return (
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>Tool permissions</h3>
      <Banner kind="info">
        No rule means allowed, so a fresh install exposes the whole catalogue and you subtract from
        it. A deny beats an allow, and a rule on a specific tool beats one on its whole server. Every
        rule is enforced both when listing tools and when calling them — hiding a tool without
        refusing the call would not be access control.
      </Banner>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const isServer = target.startsWith('server:');
          api
            .addPolicy({
              role,
              serverId: isServer ? target.slice('server:'.length) : null,
              exposedName: isServer ? null : target.slice('tool:'.length),
              effect,
            })
            .then(() => {
              onNotice('Rule added. Affected clients were told their tool list changed.');
              policies.reload();
            })
            .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
        }}
      >
        <div className="field-row">
          <div className="field">
            <label htmlFor="p-role">Role</label>
            <select id="p-role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="p-target">Applies to</label>
            <select id="p-target" required value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Choose a server or a tool…</option>
              {servers.data?.servers.map((s) => (
                <option key={s.id} value={`server:${s.id}`}>
                  whole server: {s.slug}
                </option>
              ))}
              {tools.map((t) => (
                <option key={t.exposedName} value={`tool:${t.exposedName}`}>
                  tool: {t.exposedName}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="p-effect">Effect</label>
            <select id="p-effect" value={effect} onChange={(e) => setEffect(e.target.value as 'allow' | 'deny')}>
              <option value="deny">deny</option>
              <option value="allow">allow</option>
            </select>
          </div>
        </div>
        <button type="submit" className="primary" disabled={!target}>
          Add rule
        </button>
      </form>

      <h4>Current rules</h4>
      {policies.loading && <Spinner />}
      {policies.data?.policies.length === 0 && (
        <p className="muted">
          No rules, so every role can use every tool. The default install denies members the write
          tools; if that is missing, it was removed.
        </p>
      )}
      {policies.data && policies.data.policies.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Role</th>
              <th>Effect</th>
              <th>Applies to</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {policies.data.policies.map((p: Policy) => (
              <tr key={p.id}>
                <td>
                  <span className="pill off">{p.role}</span>
                </td>
                <td>
                  <span className={`pill ${p.effect === 'deny' ? 'bad' : 'ok'}`}>{p.effect}</span>
                </td>
                <td className="mono small">
                  {p.exposed_name ??
                    `whole server: ${servers.data?.servers.find((s) => s.id === p.server_id)?.slug ?? p.server_id}`}
                </td>
                <td>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      void api
                        .deletePolicy(p.id)
                        .then(() => {
                          onNotice('Rule removed.');
                          policies.reload();
                        })
                        .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
                    }}
                  >
                    delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
