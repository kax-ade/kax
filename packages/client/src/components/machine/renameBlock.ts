import type { MachineWriteAccess } from "../machineAccessState.js";

/**
 * Why the rename is disabled, or `undefined` when it is not — **four refusals, not one**.
 *
 * The single sentence this replaces was a permission claim, and it was made in three states where
 * the relay had claimed nothing at all. A machine's *owner*, against a relay too old to serve
 * `PATCH /machines/{id}`, was told "only the owner and this workspace's admins can rename it" — a
 * statement that is both false and unactionable, and the bug this function exists to close.
 *
 * The states, in precedence order:
 *
 * - **`local`** — no relay in front of this machine. The name is a row on a relay, so there is
 *   nothing here to rename; `renameMachine` would throw for want of an active server.
 * - **`unsupported`** — the relay answered about this machine and sent no `defaultName`. A current
 *   relay always sends one (`toMachineInfo` reads a `NOT NULL` column), so its absence means the
 *   relay predates renaming — and it has no `PATCH /machines/{id}` either. Detected from the roster
 *   row rather than from a version, because the row is the thing that actually knows.
 * - **`checking` / `unknown`** — `GET /machines/access` has not answered, or failed. These are facts
 *   about the *fetch*, never about the lattice, so neither may be worded as a refusal. `unknown`
 *   carries a retry, because the access fetch has none of its own and a lock with no way out is a
 *   dead end — the argument `MachineAccessNotice` makes, which cannot help here: this reader's
 *   *permission* is `write`, so that notice renders nothing.
 * - **`denied`** — the relay resolved a role and it was not enough. The only one of the four that is
 *   a statement about permissions, and now the only one worded as one.
 * - **`offline`** — the relay is unreachable, so the `PATCH` cannot leave this client. Last, and
 *   deliberately: every refusal above it will still be true when the relay comes back, and this one
 *   will not, so a reader is better served by the durable answer where there is one.
 *
 * A pure function so the precedence is testable without mounting anything.
 */
export function renameBlock(
  access: MachineWriteAccess,
  manageable: boolean,
  /** `false` when the roster row is present and carries no `defaultName`. See `unsupported`. */
  relayKnowsRenames: boolean,
  /** The relay behind this context is unreachable. Optional, so existing callers are unchanged. */
  relayOffline = false,
): { key: "machine.settings.renameLocal" | "machine.settings.renameUnsupported" | "machine.settings.accessChecking" | "machine.settings.accessUnknown" | "machine.settings.renameDenied" | "connection.relayOffline.controlTooltip"; retry: boolean } | undefined {
  if (access === "local") return { key: "machine.settings.renameLocal", retry: false };
  if (!relayKnowsRenames) return { key: "machine.settings.renameUnsupported", retry: false };
  if (access === "checking") return { key: "machine.settings.accessChecking", retry: false };
  if (access === "unknown") return { key: "machine.settings.accessUnknown", retry: true };
  if (!manageable) return { key: "machine.settings.renameDenied", retry: false };
  // A retry here would be the bar's Retry with a different label, and the bar is where a reader
  // meets the outage first — so this one states the fact and leaves the recovery in one place.
  if (relayOffline) return { key: "connection.relayOffline.controlTooltip", retry: false };
  return undefined;
}
