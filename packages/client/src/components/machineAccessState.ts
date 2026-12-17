import type { MachinePermission } from "@kax/protocol";
import type { MachineAccessStatus } from "../store/context.js";

/**
 * What the client knows about its standing on one machine -- **three answers, not two**.
 *
 * - `local` -- there is no relay in front of this machine, so there is no answer to wait for and
 *   nothing that could have failed.
 * - `write` / `read` / `none` -- the relay answered, in its own words.
 * - `checking` -- a relay context whose first `GET /machines/access` is still in flight (or has not
 *   started, on a context that has not connected).
 * - `unknown` -- a relay context where the fetch **failed**, or where an answer landed and did not
 *   mention this machine. Two shapes of "we asked and came away with nothing".
 *
 * `checking` and `unknown` are the split this type exists for. They used to be one thing -- an
 * absent map entry -- and that one thing was read as permission to edit, which is how a viewer with
 * `read` on somebody else's machine was handed a Remove button the daemon then refused.
 */
export type MachineWriteAccess = "local" | "write" | "read" | "none" | "checking" | "unknown";

/**
 * Resolve access without React hooks, for a caller that has to ask about **many**
 * machines in one render.
 *
 * The CHATS row's `+` infers its target by scanning every machine under the active project for the
 * first writable one, and a hook cannot be called in a loop. The alternative -- re-deriving "may I
 * write here" at that call site -- is the second opinion `relay/permissions.ts` forbids and the
 * exact shape of bug the `checking`/`unknown` split was introduced to fix, so the rule stays in one
 * function and both the hook and the loop call it.
 *
 * The three arguments are the whole input: the relay's answer for this machine (or its absence),
 * whether the context reaches machines through a relay at all, and how the fetch went.
 */
export function machineAccessState(
  permission: MachinePermission | undefined,
  relayScoped: boolean,
  status: MachineAccessStatus,
): MachineWriteAccess {
  /*
    The relay's answer first, wherever it was filed. Only *then* the context kind.

    The other order is tempting and wrong: it would make a local context override an answer that
    exists, which is this hook deciding it knows better than `GET /machines/access` -- exactly the
    second opinion `relay/permissions.ts` forbids. Nothing writes a permission against the local
    context in production (`refreshMachineAccess` always files under a `serverId`), so this order
    costs nothing and cannot be the one that goes wrong.
  */
  if (permission !== undefined) return permission;
  if (!relayScoped) return "local";
  // No row for this machine. Which of the two silences it is depends entirely on the status, and
  // `loaded` is the interesting one: the relay answers with every machine it lists for the caller
  // (`ListMachinesForUser`, byte for byte `GET /machines`), so a machine missing from an answer
  // that *did* land is one the relay declined to speak about. That is unknown, not permission --
  // and calling it `none` would be the browser deriving a verdict, which is the rule above.
  return status === "unasked" || status === "pending" ? "checking" : "unknown";
}
