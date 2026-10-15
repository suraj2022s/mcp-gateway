/**
 * Small shared pieces. Kept together because each is a handful of lines and a
 * file per component would obscure more than it reveals.
 */

import { useEffect, useState, type ReactNode } from 'react';
import type { Outcome, ServerStatus } from './api.ts';

export function Banner({ kind, children }: { kind: 'error' | 'info' | 'warn'; children: ReactNode }) {
  return (
    <div className={`banner ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

/**
 * Status pill for an upstream server.
 *
 * Colour AND text, never colour alone: the status has to survive a
 * screen-recording and a colour-blind viewer.
 */
export function StatusPill({ status }: { status: ServerStatus }) {
  const map: Record<ServerStatus, { cls: string; label: string }> = {
    connected: { cls: 'ok', label: 'Connected' },
    unreachable: { cls: 'bad', label: 'Unreachable' },
    disabled: { cls: 'off', label: 'Disabled' },
    unknown: { cls: 'warn', label: 'Unknown' },
  };
  const { cls, label } = map[status];
  return <span className={`pill ${cls}`}>{label}</span>;
}

export function OutcomePill({ outcome }: { outcome: Outcome }) {
  const map: Record<Outcome, string> = {
    success: 'ok',
    error: 'bad',
    timeout: 'warn',
    denied: 'off',
  };
  return <span className={`pill ${map[outcome]}`}>{outcome}</span>;
}

/** Absolute local time, because an audit log needs a timestamp, not "2h ago". */
export function when(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return <p className="muted">{label}</p>;
}

/**
 * Copy to clipboard with feedback.
 *
 * Falls back to selecting the text when the Clipboard API is unavailable,
 * which it is on a plain-HTTP origin in some browsers. The local demo runs over
 * HTTP, so this path is real rather than theoretical.
 */
export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');

  useEffect(() => {
    if (state === 'idle') return;
    const t = setTimeout(() => setState('idle'), 1800);
    return () => clearTimeout(t);
  }, [state]);

  return (
    <button
      type="button"
      // `void` rather than an async handler, deliberately.
      //
      // onClick is typed to return void, and an async arrow returns a promise,
      // so React discards it. Here that is harmless -- the try/catch below
      // handles both outcomes and the function cannot reject -- but the two
      // read identically to the one case that is NOT harmless, where a
      // rejection vanishes and the user sees nothing happen. `void` says the
      // promise is dropped on purpose, and keeps no-misused-promises able to
      // flag the next handler that drops one by accident.
      onClick={() => {
        void (async () => {
          try {
            await navigator.clipboard.writeText(value);
            setState('done');
          } catch {
            setState('failed');
          }
        })();
      }}
    >
      {state === 'done' ? 'Copied' : state === 'failed' ? 'Select and copy manually' : label}
    </button>
  );
}

/**
 * Confirm before doing something destructive.
 *
 * Two-step rather than window.confirm: a native dialog is invisible in a screen
 * recording and cannot be styled, and revoking a key or deleting a server is
 * exactly the kind of thing a viewer should see being confirmed.
 */
export function ConfirmButton({
  onConfirm,
  children,
  confirmLabel = 'Really?',
  className = 'danger',
}: {
  onConfirm: () => void;
  children: ReactNode;
  confirmLabel?: string;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  if (armed) {
    return (
      <button type="button" className="danger" onClick={() => { setArmed(false); onConfirm(); }}>
        {confirmLabel}
      </button>
    );
  }
  return (
    <button type="button" className={className} onClick={() => setArmed(true)}>
      {children}
    </button>
  );
}

/** Reusable async state, so every view handles loading and errors the same way. */
export function useAsync<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    load()
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(undefined);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}
