import type { ActiveScope, ContextId } from "./context.js";

/**
 * What each scope of the window was last left looking at.
 *
 * The window's scope is a path - server, workspace, project, session - and before this the client
 * remembered one level of it (`lastContextId` plus the pins) and held the two below as single
 * globals. A workspace switch therefore carried the previous workspace's `activeProjectKey` into a
 * chat list filtered to the new one, where it resolves to nothing and the list silently falls back
 * to its first entry; see `docs/superpowers/specs/2026-08-20-scope-selection-memory-design.md` §1.
 *
 * Two flat records rather than a nested tree, because the lookups are exact-key and the eviction
 * (below) has to be able to order *every* entry by recency, which a tree keyed by context would
 * only be able to do per branch.
 */
export interface SelectionMemory {
  /** {@link scopeKey} -> the `ProjectEntry.key` that workspace was last left on. */
  projects: Record<string, string>;
  /**
   * {@link scopeKey} -> the `machineId` that workspace was last left on.
   *
   * Beside `projects` rather than replacing it, because the two are still different questions
   * even though only one of them is now a control: the sidebar *selects* a machine, and the
   * active project is derived from whichever tab has focus. Both are per workspace for the same
   * reason -- a machine of one relay workspace names nothing in the next, so carrying the
   * selection across a switch would land on an id the new roster does not have.
   */
  machines: Record<string, string>;
  /** {@link sessionSlot} -> the `sessionId` that project was last left on. */
  sessions: Record<string, string>;
}

/**
 * The caps, and they are not decoration: this rides in the `cadre.settings` blob beside the theme
 * and the keybindings, and every directory ever inferred from a session cwd mints a `cwd:` project
 * key. Uncapped, the one value in `localStorage` that grows without bound is the one nothing ever
 * prunes.
 */
export const MAX_REMEMBERED_PROJECTS = 64;
/** Rosters are small; the cap is here so one unbounded record cannot appear by omission. */
export const MAX_REMEMBERED_MACHINES = 64;
export const MAX_REMEMBERED_SESSIONS = 256;

/**
 * Neither a `serverId` (a relay url, `#`, a user id) nor a workspace id can contain a newline, and
 * the key is never parsed back apart - it is only ever compared, or matched by the
 * `contextId + SEPARATOR` prefix in {@link forgetContext}.
 *
 * A separator at all, rather than plain concatenation, because without one `("s", "ab")` and
 * `("sa", "b")` are the same scope.
 */
const SEPARATOR = "\n";

export function emptySelectionMemory(): SelectionMemory {
  return { projects: {}, machines: {}, sessions: {} };
}

/**
 * One workspace of one context, including the local context - which is the ordinary case
 * `"local\n"` rather than a special one, so nothing here has to branch on it.
 *
 * A relay context with no workspace yet is deliberately **not** the same scope as any of its
 * workspaces: it is the state a server is in before its org tree lands, and letting it share a key
 * with `workspaces[0]` would file the pre-tree selection under whichever workspace happened to
 * sort first.
 */
export function scopeKey(scope: ActiveScope): string {
  return `${scope.contextId}${SEPARATOR}${scope.workspaceId ?? ""}`;
}

/**
 * One project of one workspace.
 *
 * Keyed by the scope **as well as** the project because project keys are not globally unique:
 * `cwd:d:/repo` is minted from a session's cwd in any context (`components/session-list.ts`), so a
 * project-keyed map would hand a relay workspace the session id of a local project that shares a
 * checkout path. An absent project key reads as `""`, which is a real slot rather than a degenerate
 * one - with nothing explicitly chosen the chat list shows `entries[0]`, so "this scope's default
 * project" is a place the user can have been.
 */
function sessionSlot(scope: ActiveScope, projectKey: string | undefined): string {
  return `${scopeKey(scope)}${SEPARATOR}${projectKey ?? ""}`;
}

/**
 * Write, or delete when the value is absent.
 *
 * **`undefined` deletes rather than storing a tombstone**, so "never been here" and "left here with
 * nothing selected" are one state with one behaviour: restore nothing, and let the fallbacks that
 * already exist apply.
 *
 * The delete before the set is what makes insertion order *recency* order: JS preserves insertion
 * order for string keys, so re-writing an existing key without removing it first would leave it
 * where it was first written and the eviction below would throw away entries the user is actively
 * using.
 */
function write(
  entries: Record<string, string>,
  key: string,
  value: string | undefined,
  cap: number,
): Record<string, string> {
  const next = { ...entries };
  delete next[key];
  if (value !== undefined) next[key] = value;
  return trim(next, cap);
}

/** Least recently *written* first, which insertion order makes the front of the record. */
function trim(entries: Record<string, string>, cap: number): Record<string, string> {
  const keys = Object.keys(entries);
  if (keys.length <= cap) return entries;
  const trimmed: Record<string, string> = {};
  for (const key of keys.slice(keys.length - cap)) trimmed[key] = entries[key];
  return trimmed;
}

export function rememberProject(
  memory: SelectionMemory,
  scope: ActiveScope,
  projectKey: string | undefined,
): SelectionMemory {
  return { ...memory, projects: write(memory.projects, scopeKey(scope), projectKey, MAX_REMEMBERED_PROJECTS) };
}

export function recallProject(memory: SelectionMemory, scope: ActiveScope): string | undefined {
  return memory.projects[scopeKey(scope)];
}

export function rememberMachine(
  memory: SelectionMemory,
  scope: ActiveScope,
  machineId: string | undefined,
): SelectionMemory {
  return { ...memory, machines: write(memory.machines, scopeKey(scope), machineId, MAX_REMEMBERED_MACHINES) };
}

export function recallMachine(memory: SelectionMemory, scope: ActiveScope): string | undefined {
  return memory.machines[scopeKey(scope)];
}

export function rememberSession(
  memory: SelectionMemory,
  scope: ActiveScope,
  projectKey: string | undefined,
  sessionId: string | undefined,
): SelectionMemory {
  return {
    ...memory,
    sessions: write(memory.sessions, sessionSlot(scope, projectKey), sessionId, MAX_REMEMBERED_SESSIONS),
  };
}

export function recallSession(
  memory: SelectionMemory,
  scope: ActiveScope,
  projectKey: string | undefined,
): string | undefined {
  return memory.sessions[sessionSlot(scope, projectKey)];
}

/**
 * Forget one session wherever it is remembered, in every scope and project slot (#975).
 *
 * The reader closed it, so no slot may put it back. Slots are keyed by the project that was derived
 * *when the session was chosen*, and that key has usually moved on by the time the tab closes -
 * closing it clears the derived project - so deleting only the current slot left the old one behind
 * and `useRememberedSession` reopened the chat the moment it was closed. Identity when nothing named it.
 */
export function forgetSession(memory: SelectionMemory, sessionId: string): SelectionMemory {
  const keys = Object.keys(memory.sessions).filter((key) => memory.sessions[key] === sessionId);
  if (keys.length === 0) return memory;
  const sessions = { ...memory.sessions };
  for (const key of keys) delete sessions[key];
  return { ...memory, sessions };
}

/**
 * Drop everything filed under one context.
 *
 * Signing out of a server removes the membership, its pins and its context; without this it would
 * leave that server's workspace and project keys in `localStorage` for good, which is the opposite
 * of what the one action a user takes to remove a server from this client is for.
 *
 * Matched on `contextId + SEPARATOR`, never on `contextId` alone: a bare `startsWith` would let
 * forgetting `s` take `sa`'s entries with it.
 */
export function forgetContext(memory: SelectionMemory, contextId: ContextId): SelectionMemory {
  const prefix = `${contextId}${SEPARATOR}`;
  const projects = withoutPrefix(memory.projects, prefix);
  const machines = withoutPrefix(memory.machines, prefix);
  const sessions = withoutPrefix(memory.sessions, prefix);
  // Identity when nothing matched, so a caller that publishes on change can skip the notification.
  if (projects === memory.projects && machines === memory.machines && sessions === memory.sessions) return memory;
  return { projects, machines, sessions };
}

function withoutPrefix(entries: Record<string, string>, prefix: string): Record<string, string> {
  const keys = Object.keys(entries).filter((key) => key.startsWith(prefix));
  if (keys.length === 0) return entries;
  const next = { ...entries };
  for (const key of keys) delete next[key];
  return next;
}

/**
 * Read what was persisted, treating anything unrecognised as empty.
 *
 * `localStorage` holds whatever the last build wrote, whatever another tool wrote over it, and
 * whatever a half-finished write left behind - so every layer is checked rather than asserted, and
 * a single bad entry costs that entry rather than the whole map. Losing selection memory is a
 * forgotten project; throwing here would be a client that cannot boot.
 */
export function loadSelectionMemory(value: unknown): SelectionMemory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptySelectionMemory();
  const candidate = value as { projects?: unknown; machines?: unknown; sessions?: unknown };
  return {
    projects: stringRecord(candidate.projects, MAX_REMEMBERED_PROJECTS),
    machines: stringRecord(candidate.machines, MAX_REMEMBERED_MACHINES),
    sessions: stringRecord(candidate.sessions, MAX_REMEMBERED_SESSIONS),
  };
}

function stringRecord(value: unknown, cap: number): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") entries[key] = entry;
  }
  return trim(entries, cap);
}
