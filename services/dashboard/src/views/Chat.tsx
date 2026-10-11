/**
 * The chat agent.
 *
 * The tool calls are rendered as a first-class part of the transcript, not
 * hidden behind a disclosure. The brief requires showing which tools the agent
 * called, and it is also the only way a viewer can tell the answer came from
 * the store rather than from the model's imagination.
 *
 * `actingAs` is shown for the same reason: the agent runs as the logged-in
 * user, so its calls land in the audit log under that person, and that is worth
 * making visible rather than asserting in a document.
 */

import { useEffect, useRef, useState } from 'react';
import { api, type Principal, type ToolInvocation } from '../api.ts';
import { Banner } from '../ui.tsx';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  invocations?: ToolInvocation[];
  stoppedBecause?: 'answered' | 'round-limit' | 'error';
}

/** How many prior turns to send back as context. */
const HISTORY_TURNS = 12;

const SUGGESTIONS = [
  'How many orders came in today, and what is the total revenue?',
  "What was today's order revenue converted to EUR?",
  'List the products in the store with their prices.',
  'Create a product called Brass Table Lamp priced at 2499.',
];

export function Chat({ me }: { me: Principal }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const logRef = useRef<HTMLDivElement | null>(null);

  // Keep the newest message in view as the conversation grows.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, sending]);

  async function send(message: string): Promise<void> {
    const text = message.trim();
    if (!text || sending) return;

    setDraft('');
    setError(undefined);
    setTurns((t) => [...t, { role: 'user', content: text }]);
    setSending(true);

    // Only completed user and assistant turns go back as history. The
    // intermediate tool_use and tool_result blocks stay on the server: half of
    // a tool exchange is a malformed conversation and the model API rejects it.
    const history = turns
      .slice(-HISTORY_TURNS)
      .map((t) => ({ role: t.role, content: t.content }));

    try {
      const reply = await api.chat(text, history);
      setTurns((t) => [
        ...t,
        {
          role: 'assistant',
          content: reply.reply,
          invocations: reply.invocations,
          stoppedBecause: reply.stoppedBecause,
        },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Drop the unanswered user turn so a retry does not duplicate it.
      setTurns((t) => t.slice(0, -1));
      setDraft(text);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="chat">
      {error && <Banner kind="error">{error}</Banner>}

      <Banner kind="info">
        The agent is acting as <strong>{me.userEmail}</strong> ({me.role}). It reaches the store
        through the gateway as an ordinary MCP client, so it sees only the tools your role allows
        and every call it makes appears in the audit log under your name.
      </Banner>

      <div className="chat-log" ref={logRef}>
        {turns.length === 0 && (
          <div className="panel">
            <p style={{ marginTop: 0 }}>Ask something about the store. For example:</p>
            <div className="stack">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" className="link" style={{ textAlign: 'left' }} onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
            {me.role === 'member' && (
              <p className="muted small" style={{ marginBottom: 0 }}>
                Note: as a member you have read-only tools, so the last suggestion will be refused.
                That refusal is the point — it is enforced by the gateway, not by this page.
              </p>
            )}
          </div>
        )}

        {turns.map((t, i) => (
          <div key={i}>
            {t.invocations && t.invocations.length > 0 && (
              <div className="calls">
                <h4>Tools called</h4>
                {t.invocations.map((inv, j) => (
                  <div className="call" key={j}>
                    <div className="row">
                      <span className="mono">{inv.tool}</span>
                      <span className={`pill ${inv.ok ? 'ok' : 'bad'}`}>{inv.ok ? 'ok' : 'failed'}</span>
                      <span className="muted small">{inv.durationMs} ms</span>
                    </div>
                    <div className="call-args mono">{JSON.stringify(inv.arguments)}</div>
                  </div>
                ))}
              </div>
            )}
            <div className={`bubble ${t.role}`}>{t.content}</div>
            {t.stoppedBecause === 'round-limit' && (
              <p className="muted small" style={{ maxWidth: '76ch' }}>
                The agent hit its tool-round cap. That cap exists so a confused loop cannot run
                indefinitely; raise <span className="mono">llm.maxToolRounds</span> if a genuine task
                needs more steps.
              </p>
            )}
          </div>
        ))}

        {sending && <div className="bubble assistant muted">Thinking, and calling tools if needed…</div>}
      </div>

      <form
        className="chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <label htmlFor="chat-input" className="sr-only" style={{ position: 'absolute', left: -9999 }}>
          Message
        </label>
        <input
          id="chat-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask about products or orders…"
          disabled={sending}
          autoComplete="off"
        />
        <button type="submit" className="primary" disabled={sending || !draft.trim()}>
          Send
        </button>
      </form>
    </div>
  );
}
