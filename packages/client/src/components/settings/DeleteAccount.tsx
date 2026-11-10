import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useT } from "../../i18n/index.js";
import { deleteAccount, type BlockingWorkspace, type DeleteAccountOutcome } from "../../relay/accounts.js";
import { describeRelayError } from "../../relay/errors.js";
import { useController, useSessionState } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { ExternalLink } from "lucide-react";
import { usePlatform } from "../../platform/context.js";

/**
 * Delete this membership's account on its relay (#747).
 *
 * # Why a staged confirm with the password, and not a dialog with "are you sure"
 *
 * It is the one action in settings that cannot be undone, and the relay already demands the account
 * password for it (a bearer token alone must not be able to destroy an account). So the confirm is
 * the password field itself, preceded by what will be deleted -- the same inline staged pattern
 * the retired tier switch used for its password step, rather than a modal that would ask for a click and then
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
  const t = useT();
  const platform = usePlatform();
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
      setProblem(describeRelayError(err));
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
        setProblem(t("settings.deleteAccount.passwordRequired"));
        return;
      case "password-incorrect":
        setProblem(t("settings.deleteAccount.passwordIncorrect"));
        return;
      case "signed-out":
        setProblem(t("settings.deleteAccount.signedOut"));
        return;
      case "workspace-in-use":
        setStage({ kind: "blocked", workspaces: outcome.workspaces });
        return;
      case "administrator":
        setProblem(t("settings.deleteAccount.administrator"));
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
            aria-label={t("settings.deleteAccount.openAria")}
            onClick={() => setStage({ kind: "confirm" })}
          >
            {t("settings.deleteAccount.open")}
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
            {t("settings.deleteAccount.warning", { host: hostOf(server.relayUrl) })}
          </p>
          <label className="grid gap-1 text-xs">
            <span>{t("settings.deleteAccount.passwordLabel")}</span>
            <Input
              type="password"
              value={password}
              autoComplete="current-password"
              autoFocus
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <Button type="button" size="sm" variant="link" onClick={() => {
            void platform.openExternal(new URL("/account", server.relayUrl).href)
              .catch((err: unknown) => setProblem(describeRelayError(err)));
          }}>
            <ExternalLink size={14} aria-hidden />
            {t("settings.deleteAccount.openBrowser")}
          </Button>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              variant="destructive"
              disabled={busy || password === ""}
              // A stable accessible name while the request is in flight, so a screen reader does not re-announce it.
              aria-label={t("settings.deleteAccount.confirmAria")}
            >
              {busy ? t("settings.deleteAccount.deleting") : t("settings.deleteAccount.confirm")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>
              {t("settings.deleteAccount.cancel")}
            </Button>
          </div>
        </form>
      )}

      {stage.kind === "blocked" && (
        <div className="grid gap-1 rounded-md border border-border p-2 text-xs" role="alert">
          <p>{t("settings.deleteAccount.blocked")}</p>
          <ul className="list-disc pl-4">
            {stage.workspaces.map((workspace) => (
              <li key={workspace.id}>
                {t("settings.deleteAccount.blockedItem", {
                  workspace: workspace.name,
                  reason: blockedReason(t, workspace.reason),
                })}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">{t("settings.deleteAccount.blockedRemedy")}</p>
          <div>
            <Button size="sm" variant="ghost" onClick={cancel}>
              {t("settings.deleteAccount.close")}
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
function blockedReason(t: TFunction, reason: string): string {
  switch (reason) {
    case "sole owner":
      return t("settings.deleteAccount.blockedSoleOwner");
    case "in use":
      return t("settings.deleteAccount.blockedInUse");
    default:
      return t("settings.deleteAccount.blockedOther");
  }
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
