import { useEffect, useRef, useState } from "react";
import { Copy, Download } from "lucide-react";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { recoverWithCode } from "../../relay/enrolment.js";
import type { JoinedServer } from "../../store/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * The recovery half of enrolment, moved out of `LoginPanel` unchanged.
 *
 * This is the part of sign-in that has nothing to do with how the token was obtained, and it
 * is the part that is easiest to lose while rewriting everything around it — losing it looks
 * like success until someone loses their last device. The logic now lives in relay/enrolment.ts
 * with tests naming each step; this file is the two screens that logic needs.
 *
 * Two screens, because there are two situations:
 *
 *   - **A new account.** Material was just minted and the code exists in memory exactly once.
 *     It is shown, and the user acknowledges it before anything continues.
 *   - **An existing account on a new machine.** Material exists elsewhere and this device holds
 *     none. It must not mint more — that would orphan every other device's wrap — so the user's
 *     code is the only way through. "Continue without recovery" stays available because a
 *     working session now is worth more than a recovery path later, and it is their call.
 */
export function ShowRecoveryCode({
  recoveryCode,
  onAcknowledged,
  onSave,
  saveStatus,
}: {
  recoveryCode: string;
  onAcknowledged: () => void;
  /**
   * Offer "Save to file" beside Copy.
   *
   * Optional, and absent means the button is not rendered — so the sign-in path and the settings path
   * share one screen while only the callers that can actually write a file offer to. The writing
   * itself is the caller's, because the two targets differ (a browser download versus a native save
   * dialog) and this component has no business knowing which one it is inside.
   */
  onSave?: () => void;
  /** Rendered beside the copy status. Empty string shows nothing, including after a cancelled save. */
  saveStatus?: string;
}) {
  const t = useT();
  const [copyStatus, setCopyStatus] = useState("");

  async function copy(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyStatus(t("signin.recoveryStep.copyUnavailable"));
      return;
    }
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopyStatus(t("signin.recoveryStep.copied"));
    } catch {
      setCopyStatus(t("signin.recoveryStep.copyFailed"));
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border bg-background p-4" role="status" aria-live="polite">
      <div>
        <h2 className="text-sm font-semibold">{t("signin.recoveryStep.saveTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("signin.recoveryStep.saveBody")}
        </p>
      </div>
      <p className="select-all rounded-md border border-border bg-card px-3 py-2 font-mono text-lg font-semibold tracking-widest">
        {recoveryCode}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => void copy()} aria-label={t("signin.recoveryStep.copyAria")}>
          <Copy aria-hidden />
          {t("signin.recoveryStep.copyCta")}
        </Button>
        {onSave ? (
          <Button type="button" variant="outline" onClick={onSave} aria-label="save recovery code to a file">
            <Download aria-hidden />
            Save to file
          </Button>
        ) : null}
        <Button type="button" onClick={onAcknowledged}>
          {t("signin.recoveryStep.acknowledgeCta")}
        </Button>
      </div>
      {copyStatus || saveStatus ? (
        <p className="text-xs text-muted-foreground">{[copyStatus, saveStatus].filter(Boolean).join(" · ")}</p>
      ) : null}
    </div>
  );
}

export function RecoverWithCode({
  server,
  token,
  status,
  onRecovered,
  onSkipped,
  fetchImpl,
}: {
  server: JoinedServer;
  token: string;
  status?: RecoveryStatusResponse;
  onRecovered: (server: JoinedServer) => void;
  onSkipped: () => void;
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const [showForm, setShowForm] = useState(false);
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  // The same guard `SignInDialog` holds, one level down and for the same reason: recovery is a
  // network round trip, and a user who closes the dialog while it is in flight must not be
  // signed in by its completion. Guarding only the parent does not cover this -- `onRecovered`
  // is called from here, after an await.
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  async function submit(): Promise<void> {
    const trimmed = code.trim();
    if (!trimmed) return;
    setBusy(true);
    setProblem("");
    try {
      const unlocked = await recoverWithCode(server, token, trimmed, status, undefined, fetchImpl);
      if (!live.current) return;
      // Null is a wrong code, which is an ordinary thing for a person to do rather than an
      // error to render as a stack of relay wording.
      if (unlocked === null) {
        setProblem(t("signin.recoveryStep.incorrectCode"));
        return;
      }
      onRecovered(unlocked);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border bg-background p-4">
      <div>
        <h2 className="text-sm font-semibold">{t("signin.recoveryStep.recoverTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("signin.recoveryStep.recoverBody")}
        </p>
      </div>
      {!showForm ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => setShowForm(true)}>
              {t("signin.recoveryStep.recoverStartCta")}
            </Button>
            <Button type="button" variant="outline" onClick={onSkipped}>
              {t("signin.recoveryStep.skipCta")}
            </Button>
          </div>
          {/* Beside the button rather than behind a confirmation: skipping is a legitimate choice
              and the cost is one sentence, so a dialog would be in the way of a decision it is not
              helping the user make. See `skipCost` for what changed to make it worth saying. */}
          <p className="text-xs text-muted-foreground">{t("signin.recoveryStep.skipCost")}</p>
        </div>
      ) : (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="signin-recovery-code">{t("signin.recoveryStep.codeLabel")}</Label>
            <Input
              id="signin-recovery-code"
              aria-label={t("signin.recoveryStep.codeAria")}
              /* A recovery code is a one-time credential, and this is the field a password manager
                 should offer to fill rather than treat as a new password to save. `characters`
                 stops a phone's keyboard fighting the `toUpperCase` below - without it the first
                 letter of each group is typed lower case and rewritten on every keystroke. */
              autoComplete="one-time-code"
              autoCapitalize="characters"
              value={code}
              placeholder="ABCD-EFGH-JKLM-NPQR"
              onChange={(event) => setCode(event.target.value.toUpperCase())}
            />
          </div>
          {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !code.trim()}>
              {busy ? t("signin.recoveryStep.recoveringCta") : t("signin.recoveryStep.recoverCta")}
            </Button>
            {/* Disabled while a recovery is in flight. Skipping mid-request completes the
                sign-in without the material, and then the request lands and completes it
                again with it: two completions, and which one wins is a matter of timing. The
                button before the form is not gated, because nothing is in flight there. */}
            <Button type="button" variant="outline" disabled={busy} onClick={onSkipped}>
              {t("signin.recoveryStep.skipCta")}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
