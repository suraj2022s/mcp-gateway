/**
 * The audit log.
 *
 * Every tool call, whoever made it. A member sees their own entries and an
 * admin sees everyone's; the gateway decides that, not this page.
 *
 * There is deliberately no arguments column. Tool arguments routinely contain
 * customer names, emails and addresses, so the gateway stores a digest rather
 * than the values. An audit log that quietly becomes a second copy of personal
 * data is a liability rather than a control, and the note in the UI explains
 * that rather than leaving a reader wondering what is missing.
 */

import { useMemo, useState } from 'react';
import { api, type AuditEntry, type Outcome } from '../api.ts';
import { Banner, OutcomePill, Spinner, useAsync, when } from '../ui.tsx';

const PAGE = 100;

export function Audit() {
  const [offset, setOffset] = useState(0);
  const [outcome, setOutcome] = useState<Outcome | 'all'>('all');
  const [filter, setFilter] = useState('');
  const page = useAsync(() => api.audit(PAGE, offset), [offset]);

  const rows = useMemo(() => {
    const all = page.data?.entries ?? [];
    const needle = filter.trim().toLowerCase();
    return all.filter((e) => {
      if (outcome !== 'all' && e.outcome !== outcome) return false;
      if (!needle) return true;
      return (
        e.tool.toLowerCase().includes(needle) ||
        (e.user_email ?? '').toLowerCase().includes(needle) ||
        (e.server_slug ?? '').toLowerCase().includes(needle)
      );
    });
  }, [page.data, outcome, filter]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const e of page.data?.entries ?? []) c[e.outcome] = (c[e.outcome] ?? 0) + 1;
    return c;
  }, [page.data]);

  return (
    <>
      {page.error && <Banner kind="error">{page.error}</Banner>}

      <div className="panel">
        <div className="row">
          <div style={{ minWidth: 190 }}>
            <label htmlFor="outcome">Outcome</label>
            <select id="outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as Outcome | 'all')}>
              <option value="all">All outcomes</option>
              <option value="success">success</option>
              <option value="error">error</option>
              <option value="timeout">timeout</option>
              <option value="denied">denied</option>
            </select>
          </div>
          <div style={{ flex: 1, minWidth: 220 }}>
            <label htmlFor="filter">Filter</label>
            <input
              id="filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="tool, user or server"
            />
          </div>
        </div>
        <div className="row small muted" style={{ marginTop: 10 }}>
          <span>
            scope: <strong>{page.data?.scope === 'self' ? 'your own calls' : 'all users'}</strong>
          </span>
          {Object.entries(counts).map(([k, v]) => (
            <span key={k}>
              {k}: <strong>{v}</strong>
            </span>
          ))}
        </div>
      </div>

      <div className="panel">
        {page.loading && <Spinner label="Reading the audit log…" />}
        {page.data && rows.length === 0 && (
          <p className="muted" style={{ margin: 0 }}>
            No entries match. Tool calls appear here as soon as they are made, from the chat agent and
            from external MCP clients alike.
          </p>
        )}
        {rows.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>User</th>
                <th>Via</th>
                <th>Server</th>
                <th>Tool</th>
                <th>Took</th>
                <th>Outcome</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e: AuditEntry) => (
                <tr key={e.id}>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{when(e.started_at)}</td>
                  <td className="small">{e.user_email ?? '—'}</td>
                  <td>
                    {/* 'chat' is the dashboard agent acting as this user; 'mcp'
                        is an external client such as Claude Code. Both go
                        through the same code path. */}
                    <span className="pill neutral">{e.actor}</span>
                  </td>
                  <td className="small">{e.server_slug ?? '—'}</td>
                  <td className="mono small">{e.tool}</td>
                  <td className="small">{e.duration_ms} ms</td>
                  <td><OutcomePill outcome={e.outcome} /></td>
                  <td className="small muted">{e.error_class ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Newer
          </button>
          <button
            type="button"
            disabled={(page.data?.entries.length ?? 0) < PAGE}
            onClick={() => setOffset(offset + PAGE)}
          >
            Older
          </button>
          <span className="muted small">rows {offset + 1}–{offset + (page.data?.entries.length ?? 0)}</span>
          <button type="button" className="link" onClick={() => page.reload()}>
            Refresh
          </button>
        </div>

        <p className="muted small" style={{ marginBottom: 0, marginTop: 12 }}>
          There is no arguments column by design. Tool arguments contain customer data, so the
          gateway records a digest of them rather than the values themselves.
        </p>
      </div>
    </>
  );
}
