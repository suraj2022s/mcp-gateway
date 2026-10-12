/**
 * App shell: session handling and view switching.
 *
 * No router library. There are a handful of views and no need for deep links or
 * URL state, so a discriminated union in component state is less machinery than
 * a router and one fewer dependency to justify.
 */

import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type Principal } from './api.ts';
import { Banner } from './ui.tsx';
import { Servers } from './views/Servers.tsx';
import { Chat } from './views/Chat.tsx';
import { Keys } from './views/Keys.tsx';
import { Audit } from './views/Audit.tsx';
import { Team } from './views/Team.tsx';
import { Stores } from './views/Stores.tsx';

type View = 'servers' | 'stores' | 'chat' | 'keys' | 'audit' | 'team';

interface NavEntry {
  id: View;
  label: string;
  adminOnly?: boolean;
  blurb: string;
  heading: string;
}

const NAV: NavEntry[] = [
  {
    id: 'servers',
    label: 'Servers',
    heading: 'Upstream MCP servers',
    blurb:
      'Every registered server, its live status, and the tools it exposes through the gateway. Status refreshes on its own.',
  },
  {
    id: 'stores',
    label: 'Stores',
    heading: 'Stores',
    blurb:
      'Provision a WooCommerce store into its own namespace, with its own database, volumes and Ingress host. Its MCP server registers itself, and its tools are prefixed with the store slug.',
  },
  {
    id: 'chat',
    label: 'Chat',
    heading: 'Chat agent',
    blurb:
      'Ask about the store. The agent reaches it through the gateway as you, using only the tools your role allows, and shows every tool it called.',
  },
  {
    id: 'keys',
    label: 'API keys',
    heading: 'API keys',
    blurb:
      'One gateway URL plus one key gets an MCP client every tool from every enabled server. You never see the upstream servers’ own credentials.',
  },
  {
    id: 'audit',
    label: 'Audit log',
    heading: 'Audit log',
    blurb: 'Every tool call: who, which server and tool, when, how long it took, and whether it succeeded.',
  },
  {
    id: 'team',
    label: 'Team',
    heading: 'Team and permissions',
    blurb: 'Members, their roles, and which tools each role may use.',
    adminOnly: true,
  },
];

export function App() {
  const [me, setMe] = useState<Principal | undefined>();
  const [checking, setChecking] = useState(true);
  const [view, setView] = useState<View>('servers');

  // Ask the gateway who we are on mount, so a page refresh keeps the session
  // rather than bouncing back to the login form.
  const refreshMe = useCallback(async () => {
    try {
      const { user } = await api.me();
      setMe(user);
    } catch (e) {
      // A 401 here is the normal "not logged in" case, not an error worth
      // showing. Anything else is surfaced by the view that hits it next.
      if (!(e instanceof ApiError) || e.status !== 401) {
        // eslint-disable-next-line no-console
        console.warn('session check failed', e);
      }
      setMe(undefined);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  if (checking) {
    return (
      <div className="login-wrap">
        <p className="muted">Checking your session…</p>
      </div>
    );
  }

  if (!me) return <Login onSignedIn={() => void refreshMe()} />;

  const visible = NAV.filter((n) => !n.adminOnly || me.role === 'admin');
  const current = visible.find((n) => n.id === view) ?? visible[0];

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Sections">
        <div className="brand">
          Urumi MCP Gateway
          <small>one endpoint, every server</small>
        </div>
        {visible.map((n) => (
          <button
            key={n.id}
            type="button"
            className="nav-item"
            aria-current={current.id === n.id ? 'page' : undefined}
            onClick={() => setView(n.id)}
          >
            {n.label}
          </button>
        ))}
        <div className="whoami">
          <strong>{me.userEmail}</strong>
          <span className={`pill ${me.role === 'admin' ? 'neutral' : 'off'}`}>{me.role}</span>
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              className="link"
              onClick={() => {
                void api.logout().finally(() => setMe(undefined));
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </nav>

      <main className="main">
        <header>
          <h1>{current.heading}</h1>
          <p>{current.blurb}</p>
        </header>

        {current.id === 'servers' && <Servers me={me} />}
        {current.id === 'stores' && <Stores me={me} />}
        {current.id === 'chat' && <Chat me={me} />}
        {current.id === 'keys' && <Keys me={me} />}
        {current.id === 'audit' && <Audit />}
        {current.id === 'team' && me.role === 'admin' && <Team me={me} />}
      </main>
    </div>
  );
}

function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  return (
    <div className="login-wrap">
      <form
        className="panel login-card"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          api
            .login(email.trim(), password)
            .then(() => onSignedIn())
            .catch((err: unknown) =>
              setError(err instanceof Error ? err.message : String(err)),
            )
            .finally(() => setBusy(false));
        }}
      >
        <h1 style={{ marginTop: 0, fontSize: 21 }}>Urumi MCP Gateway</h1>
        <p className="muted small">Sign in to manage servers, keys and the chat agent.</p>

        {error && <Banner kind="error">{error}</Banner>}

        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <button type="submit" className="primary" disabled={busy} style={{ width: '100%' }}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
