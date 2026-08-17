import type { Role } from "@cadre/protocol";

/**
 * Who may do what to a plain shell terminal
 * (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md` §4).
 *
 * ## The threat model, stated before the controls
 *
 * Two controls that look obvious are **unenforceable**, and saying so is what keeps the rest honest:
 *
 * - *"Only a human's connection may open a shell."* The agent runs as the same OS user as `cadred`.
 *   It can read the environment, the local config and any bearer credential the daemon holds, and
 *   open its own connection claiming to be the UI. There is no unforgeable distinction between the
 *   two without OS-level isolation or a privileged local IPC channel, and CADRE has neither. A
 *   client-supplied "I am a human" field is decoration.
 * - *"The agent's only route to the machine is a tool call the daemon can gate."* `PreToolUse` is a
 *   policy integration, not a sandbox: an approved long-running process, an MCP server, or a
 *   compromised agent binary all act outside any later decision.
 *
 * So the honest position: **against a same-user adversary a shell adds no capability** — an owner who
 * can approve a `Bash` call already has arbitrary code execution on that host. **A shell is a real
 * escalation for a _collaborator_**, and that is who these controls are for. They live here, in the
 * daemon, where a client cannot argue with them.
 *
 * ## What is actually checked
 *
 * Three independent facts, and the independence is the point:
 *
 * 1. **A principal.** Operations are owned by an authenticated identity, not by a connection: a
 *    connection is ephemeral, panels are hidden rather than closed, and a terminal must survive a
 *    reload. Closing on disconnect breaks that; retaining without a durable owner creates an orphan
 *    nobody can control.
 * 2. **A role.** From the daemon's own share table, not from the shape of the connection.
 * 3. **Locality**, verified by the server that accepted the socket. "Owns the machine" conflates
 *    role and locality — a **remote connection can authenticate as the owner** — so increment one
 *    requires an owner-role principal *and* a server-verified local transport, and a remote owner is
 *    refused over direct WebSocket, relay and WebRTC alike.
 *
 * Remote shells are increment two. They need the key lifecycle §2 names — sessionless membership,
 * replay authorization and revocation — not a flag flip, which is why locality is refused here
 * rather than made configurable.
 */

export type ShellDenialReason =
  | "no-identity"
  | "not-local"
  | "role"
  | "not-owner"
  | "elevated";

export interface ShellRequester {
  connectionId: string;
  identity?: { userId: string; name: string };
  /** Server-verified. **Absent means not local** — see `ReplyContext.local`. */
  local?: boolean;
}

export interface ShellAuthorizerDeps {
  /**
   * This principal's role on this machine.
   *
   * Deliberately a *different question* from locality, and answered from a different source: the
   * daemon's share table plus the connection namespace, versus the accepted socket's peer address.
   * Two checks that read one fact are one check wearing a disguise.
   */
  roleFor: (requester: ShellRequester) => Role | undefined;
  /** Is `cadred` itself running elevated? See {@link isElevated} in `src/adapter/pty/shell.ts`. */
  isElevated: () => boolean;
}

export type ShellDecision =
  | { allowed: true; principal: string }
  | { allowed: false; reason: ShellDenialReason; message: string };

/**
 * Refusal text, fixed per reason.
 *
 * Fixed rather than composed, so a refusal never reports whether the object it named exists. A
 * caller learning "no such terminal" versus "not yours" from the wording is an enumeration oracle
 * over other people's terminals.
 */
const DENIAL_MESSAGE: Record<ShellDenialReason, string> = {
  "no-identity": "a terminal needs an identified caller; send client.hello first",
  "not-local": "terminals are local-only in this release: this connection did not come from this machine",
  role: "this caller's role does not permit a terminal on this machine",
  "not-owner": "no such terminal",
  elevated: "cadred is running elevated, so it will not open a terminal",
};

export function shellDenial(reason: ShellDenialReason): { allowed: false; reason: ShellDenialReason; message: string } {
  return { allowed: false, reason, message: DENIAL_MESSAGE[reason] };
}

/**
 * May this caller touch shell terminals at all?
 *
 * **Consulted by every operation, not only `open`** (§4). Refusing `shell.open` while leaving
 * `list`, `attach`, `input`, `resize`, `snapshot` or `close` reachable *is* the approval bypass this
 * feature was meant to prevent: an agent lists an existing terminal and writes to it. Output
 * delivery consults it too, because omitting a terminal from a client's UI is not a boundary.
 *
 * The order of the checks is chosen for what a refusal reveals. Elevation is a property of this
 * daemon and is safe to state to anyone; identity and locality are properties of the caller's own
 * connection, which it already knows; the role is the only one that says anything about this
 * machine's configuration, so it comes last.
 */
export function authorizeShell(requester: ShellRequester, deps: ShellAuthorizerDeps): ShellDecision {
  if (deps.isElevated()) return shellDenial("elevated");
  const principal = requester.identity?.userId;
  // An anonymous caller cannot own anything, and ownership is the whole basis of every later check.
  // This is not "authentication" in a strong sense — the id is asserted on a direct connection — but
  // an *absent* id would make every terminal on the machine belong to the same nobody.
  if (principal === undefined || principal === "") return shellDenial("no-identity");
  if (requester.local !== true) return shellDenial("not-local");
  // `collaborator` is deliberately not enough. §4: a shell is a real escalation *for a
  // collaborator*, which is precisely who must not have one.
  if (deps.roleFor(requester) !== "owner") return shellDenial("role");
  return { allowed: true, principal };
}

/**
 * Does this authorized principal own this particular terminal?
 *
 * Separate from {@link authorizeShell} because they answer different questions and both are
 * required: the first says this caller may have terminals, the second says this caller may have
 * *that* one. Collapsing them would let one owner-role principal reach another's terminal, and a
 * terminal id is not an authorization check however random it is.
 */
export function ownsTerminal(principal: string, terminal: { ownerUserId: string }): boolean {
  return terminal.ownerUserId === principal;
}
