/**
 * Typed client for the gateway's REST API.
 *
 * Every request is a same-origin relative path with `credentials: 'include'`,
 * because the session is an HttpOnly cookie. That is deliberate: a token the
 * JavaScript could read would be a token an injected script could steal, and
 * the brief is explicit that credentials must not be exposed to the browser.
 *
 * One important thing this file does NOT have: any way to read an upstream
 * server's credential. The API only ever returns whether one is set plus a
 * four-character hint, and there is no type here that could hold the value,
 * so a future change cannot accidentally render one.
 */

export type Role = 'admin' | 'member';
export type ServerStatus = 'connected' | 'unreachable' | 'disabled' | 'unknown';
export type Outcome = 'success' | 'error' | 'timeout' | 'denied';
export type Actor = 'mcp' | 'chat';

export interface Principal {
  userId: string;
  userEmail: string;
  role: Role;
  apiKeyId: string | null;
  actor: Actor;
}

export interface CatalogTool {
  exposedName: string;
  originalName: string;
  description: string | null;
  changedPending: boolean;
  annotations: Record<string, unknown> | null;
}

/** A tool whose upstream definition changed after it was approved. */
export interface ChangedTool {
  originalName: string;
  exposedName: string;
  currentDescription: string | null;
  previousDescription: string | null;
  previousSha256: string | null;
  currentSha256: string;
}

/**
 * A registered upstream server.
 *
 * The admin-only fields are OPTIONAL because the gateway returns a reduced
 * record to members on purpose: they need to know which servers exist and
 * whether they are healthy, but not the upstream URLs, whether a credential is
 * configured, or that tools exist which they are denied. The types reflect that
 * rather than letting a member view read `undefined` out of a field the
 * compiler promised would be there.
 */
export interface UpstreamServer {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  status: ServerStatus;
  protocolEra: 'modern' | 'legacy' | null;
  toolCount: number;
  tools: CatalogTool[];

  // Admin only, from here down.
  url?: string;
  statusReason?: string | null;
  lastProbeAt?: string | null;
  callTimeoutMs?: number;
  /** Never the credential itself. `set` plus a tail, and nothing more. */
  credential?: { header: string | null; set: boolean; hint?: string };
  /** The baseline an admin needs to review a changed definition. */
  changed?: ChangedTool[];
}

export interface Member {
  id: string;
  email: string;
  role: Role;
  createdAt: string;
}

export interface ApiKey {
  id: string;
  name: string;
  email: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface NewApiKey {
  id: string;
  name: string;
  /** The only moment this value exists anywhere. It is never stored. */
  key: string;
  warning: string;
}

export interface AuditEntry {
  id: number;
  user_id: string | null;
  user_email: string | null;
  api_key_id: string | null;
  actor: Actor;
  server_id: string | null;
  server_slug: string | null;
  tool: string;
  exposed_name: string | null;
  started_at: string;
  duration_ms: number;
  outcome: Outcome;
  error_class: string | null;
  arg_digest: string | null;
}

export interface Policy {
  id: string;
  role: Role;
  server_id: string | null;
  exposed_name: string | null;
  effect: 'allow' | 'deny';
}

export interface VisibleTool {
  name: string;
  server: string;
  description: string | null;
  inputSchema: unknown;
  annotations: Record<string, unknown> | null;
}

export interface ToolInvocation {
  tool: string;
  arguments: unknown;
  durationMs: number;
  ok: boolean;
  summary: string;
}

export interface ChatReply {
  reply: string;
  invocations: ToolInvocation[];
  rounds: number;
  stoppedBecause: 'answered' | 'round-limit' | 'error';
  actingAs: { email: string; role: Role };
}

/** Carries the status so callers can distinguish 401 and 403 from a real fault. */
/** A provisioned store. Mirrors storeView() in the gateway's API. */
export interface Store {
  id: string;
  slug: string;
  name: string;
  namespace: string;
  url: string;
  host: string;
  status: 'provisioning' | 'ready' | 'failed' | 'deleting';
  statusReason: string | null;
  ownerEmail: string | null;
  /** `<slug>__`, so it is obvious which store a tool acts on. */
  toolPrefix: string;
  createdAt: string;
  updatedAt: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      // The session cookie. Without this every request is anonymous and the
      // whole app appears logged out.
      credentials: 'include',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Could not reach the gateway. Is it running?', 0);
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(`The gateway returned a non-JSON response (HTTP ${res.status})`, res.status, text.slice(0, 300));
  }

  if (!res.ok) {
    const payload = parsed as { error?: string; detail?: unknown } | null;
    throw new ApiError(payload?.error ?? `HTTP ${res.status}`, res.status, payload?.detail);
  }
  return parsed as T;
}

export const api = {
  // auth
  login: (email: string, password: string) =>
    request<{ user: { id: string; email: string; role: Role } }>('POST', '/api/auth/login', { email, password }),
  logout: () => request<{ ok: true }>('POST', '/api/auth/logout'),
  me: () => request<{ user: Principal }>('GET', '/api/auth/me'),

  // servers
  servers: () => request<{ servers: UpstreamServer[] }>('GET', '/api/servers'),
  addServer: (input: {
    slug: string;
    name: string;
    url: string;
    credentialHeader?: string;
    credential?: string;
    callTimeoutMs?: number;
  }) => request<{ id: string; slug: string }>('POST', '/api/servers', input),
  patchServer: (
    id: string,
    patch: Partial<{
      name: string;
      url: string;
      enabled: boolean;
      credentialHeader: string;
      credential: string;
      callTimeoutMs: number;
    }>,
  ) => request<{ ok: true }>('PATCH', `/api/servers/${id}`, patch),
  deleteServer: (id: string) => request<{ ok: true }>('DELETE', `/api/servers/${id}`),
  approveTool: (serverId: string, originalName: string) =>
    request<{ ok: true }>('POST', `/api/servers/${serverId}/tools/${encodeURIComponent(originalName)}/approve`),

  // stores (the multi-store bonus; 501 when provisioning is disabled)
  stores: () => request<{ stores: Store[]; inFlight: number }>('GET', '/api/stores'),
  createStore: (slug: string, name?: string) =>
    request<{ store: Store }>('POST', '/api/stores', name ? { slug, name } : { slug }),
  deleteStore: (id: string) => request<{ store: Store }>('DELETE', `/api/stores/${id}`),

  // members
  members: () => request<{ members: Member[] }>('GET', '/api/members'),
  addMember: (email: string, password: string, role: Role) =>
    request<Member>('POST', '/api/members', { email, password, role }),
  deleteMember: (id: string) => request<{ ok: true }>('DELETE', `/api/members/${id}`),

  // keys
  keys: () => request<{ keys: ApiKey[] }>('GET', '/api/keys'),
  createKey: (name: string, userId?: string) =>
    request<NewApiKey>('POST', '/api/keys', userId ? { name, userId } : { name }),
  revokeKey: (id: string) => request<{ ok: true; alreadyRevoked: boolean }>('POST', `/api/keys/${id}/revoke`),

  // audit
  audit: (limit: number, offset: number) =>
    request<{ entries: AuditEntry[]; scope: 'all' | 'self' }>('GET', `/api/audit?limit=${limit}&offset=${offset}`),

  // policies
  policies: () => request<{ policies: Policy[] }>('GET', '/api/policies'),
  addPolicy: (input: {
    role: Role;
    serverId: string | null;
    exposedName: string | null;
    effect: 'allow' | 'deny';
  }) => request<Policy>('POST', '/api/policies', input),
  deletePolicy: (id: string) => request<{ ok: true }>('DELETE', `/api/policies/${id}`),

  // tools and chat
  tools: () => request<{ tools: VisibleTool[] }>('GET', '/api/tools'),
  chat: (message: string, history: { role: 'user' | 'assistant'; content: string }[]) =>
    request<ChatReply>('POST', '/api/chat', { message, history }),
};
