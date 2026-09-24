import { useEffect, useRef, useState } from "react";
import { deleteAccount, type BlockingWorkspace, type DeleteAccountOutcome } from "../../relay/accounts.js";
import { useController, useSessionState } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";

/**
 * Delete this membership's account on its relay (#747).
 *
 * # Why a staged confirm with the password, and not a dialog with "are you sure"
 *
 * It is the one action in settings that cannot be undone, and the relay already demands the account
 * password for it (a bearer token alone must not be able to destroy an account). So the confirm is
 * the password field itself, preceded by what will be deleted -- the same inline staged pattern
 * `SecurityTier` uses for its password step, rather than a modal that would ask for a click and then
 * a password anyway.
 *
 * # After it succeeds
 *
 * The account is gone whatever happens next, so the local clean-up must not be able to report a
 * failure as though the deletion had not happened: the membership is signed out as `ServerMenu`'s
 * Sign out does it -- disconnect, forget, drop the offline cache -- with the disconnect and the cache
 * best-effort, and `removeServer` unconditional. That unmounts this row, so the confirmation is
 * handed to `onDeleted` for the section to show.
 *
 * What stays behind, knowingly: `removeServer` keeps the membership's device key and USK in the
 * credential store (archive grants are sealed to them, which is right for a sign-out). For a deleted
 * account the relay has deleted those grants, so the keys protect nothing; removing them needs a
 * deletion-specific "forget" path in the credential store, which does not exist yet.
 */
export interface DeleteAccountProps {
  server: JoinedServer;
  /** This membership's own bearer token; with none, the control is not offered. */
  token: string | undefined;
  fetchImpl?: typeof fetch;
  /** The request, injected for tests. */
  deleteImpl?: typeof deleteAccount;
  /** Called once the relay has deleted the account, before this row goes away. */
  onDeleted?: (server: JoinedServer) => void;
}

type Stage = { kind: "idle" } | { kind: "confirm" } | { kind: "blocked"; workspaces: BlockingWorkspace[] };

export function DeleteAccount({ server, token, fetchImpl, deleteImpl = deleteAccount, onDeleted }: DeleteAccountProps) {
  const controller = useController();
  const removeServer = useSessionState((s) => s.removeServer);
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  // Set when the confirm closes, so focus goes back to the button that opened it rather than to
  // <body> -- the control the keyboard was on no longer exists.
  const returnFocus = useRef(false);

  useEffect(() => {
    if (stage.kind === "idle" && returnFocus.current) {
      returnFocus.current = false;
      trigger.current?.focus();
    }
  }, [stage]);

  if (token === undefined) return null;

  async function confirm(): Promise<void> {
    if (token === undefined || busy) return;
    setBusy(true);
    setProblem("");
    let outcome: DeleteAccountOutcome;
    try {
      outcome = await deleteImpl(server.relayUrl, token, password, fetchImpl);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      // Cleared on every path: a password has no business outliving the request it was for.
      setPassword("");
      setBusy(false);
    }
    switch (outcome.kind) {
      case "deleted":
        onDeleted?.(server);
        // Best-effort from here: the account no longer exists, so nothing below may surface as a
        // failure of the deletion.
        await controller.disconnectContext(server.serverId).catch(() => undefined);
        removeServer(server.serverId);
        await Promise.resolve(controller.forgetRelayCache?.(server.serverId)).catch(() => undefined);
        return;
      case "password-required":
        setProblem("Enter your account password to delete the account.");
        return;
      case "password-incorrect":
        setProblem("That password is not right. Nothing was deleted.");
        return;
      case "signed-out":
        setProblem("Your sign-in on this server has expired. Sign in again, then delete the account.");
        return;
      case "workspace-in-use":
        setStage({ kind: "blocked", workspaces: outcome.workspaces });
        return;
      case "administrator":
        setProblem("Administrator accounts cannot delete themselves here. Ask the relay's operator.");
        return;
    }
  }

  function cancel(): void {
    setPassword("");
    setProblem("");
    returnFocus.current = true;
    setStage({ kind: "idle" });
  }

  return (
    <div className="grid gap-2">
      {stage.kind === "idle" && (
        <div>
          <Button
            ref={trigger}
            size="sm"
            variant="outline"
            className="text-destructive"
            aria-label="Delete account..."
            onClick={() => setStage({ kind: "confirm" })}
          >
            Delete account...
          </Button>
        </div>
      )}

      {stage.kind === "confirm" && (
        <form
          className="grid gap-2 rounded-md border border-destructive/50 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (password !== "") void confirm();
          }}
        >
          <p className="text-xs">
            This deletes your account on {hostOf(server.relayUrl)}, and it cannot be undone. Your devices
            and sign-ins, the machines you enrolled and their sessions, your archives, and any workspace
            only you use are deleted. Other people lose access to your machines. You are removed from
            workspaces you share.
          </p>
          <label className="grid gap-1 text-xs">
            <span>Your account password</span>
            <input
              type="password"
              className="rounded-md border border-input bg-background px-2 py-1"
              value={password}
              autoComplete="current-password"
              autoFocus
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              variant="destructive"
              disabled={busy || password === ""}
              // A stable accessible name while the request is in flight -- SecurityTier's reason.
              aria-label="Delete account permanently"
            >
              {busy ? "Deleting..." : "Delete account permanently"}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {stage.kind === "blocked" && (
        <div className="grid gap-1 rounded-md border border-border p-2 text-xs" role="alert">
          <p>Nothing was deleted. These workspaces would be orphaned or destroyed with your account:</p>
          <ul className="list-disc pl-4">
            {stage.workspaces.map((workspace) => (
              <li key={workspace.id}>
                {workspace.name}: {blockedReason(workspace.reason)}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            Remove the other members and what they left there, or ask the relay's operator.
          </p>
          <div>
            <Button size="sm" variant="ghost" onClick={cancel}>
              Close
            </Button>
          </div>
        </div>
      )}

      {problem !== "" && (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

/** The route's two reasons by name; anything else is described without claiming which it is. */
function blockedReason(reason: string): string {
  switch (reason) {
    case "sole owner":
      return "other people use it and you are its only owner";
    case "in use":
      return "it still holds another person's machine or archive";
    default:
      return "deleting your account would affect other people's data in it";
  }
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
