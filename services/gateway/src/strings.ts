/**
 * Small string helpers that exist to avoid a regex.
 *
 * WHY THIS FILE EXISTS
 *
 * `s.replace(/\/+$/, '')` appeared at five sites -- two URL normalisers in
 * auth/oauth.ts, the OAuth public URL in config.ts, the LLM base URL in
 * agent/chat.ts, and the resource comparison that reads an attacker-supplied
 * parameter. A ReDoS linter flagged every one of them.
 *
 * None was exploitable. Four read operator configuration, and the fifth is
 * capped at 2000 characters by the Zod schema on the request that carries it,
 * where the quadratic worst case is microseconds. The honest answer was "these
 * are bounded", and the honest answer was not good enough: keeping the rule at
 * `error` would have meant five suppressions, and a rule with five suppressions
 * is a rule nobody reads when it finds the sixth regex, which might be the one
 * that matters.
 *
 * So the idiom is gone instead. One linear implementation, no backtracking to
 * reason about, and one fewer repeated expression -- which is the same argument
 * that removed the duplicate hashesEqual.
 */

const SLASH = 47;

/** `https://host/path///` -> `https://host/path`. Linear, no regex. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === SLASH) end--;
  return end === value.length ? value : value.slice(0, end);
}
