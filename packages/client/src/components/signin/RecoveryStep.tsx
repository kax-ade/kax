import { useEffect, useRef, useState } from "react";
import { Copy, Download } from "lucide-react";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { recoverWithCode, recoverWithKey } from "../../relay/enrolment.js";
import { countRecoveryKeyLabels, parseRecoveryKeyFile } from "../../relay/recovery-key-file.js";
import type { JoinedServer } from "../../store/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Textarea } from "../ui/textarea.js";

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
  const [copyError, setCopyError] = useState("");

  async function copy(): Promise<void> {
    setCopyStatus("");
    setCopyError("");
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyError(t("signin.recoveryStep.copyUnavailable"));
      return;
    }
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopyStatus(t("signin.recoveryStep.copied"));
    } catch {
      setCopyError(t("signin.recoveryStep.copyFailed"));
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border bg-background p-4" role="status" aria-live="polite">
      <div>
        <h2 className="font-display text-sm font-semibold">{t("signin.recoveryStep.saveTitle")}</h2>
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
          <Button type="button" variant="outline" onClick={onSave} aria-label={t("signin.recoveryStep.saveAria")}>
            <Download aria-hidden />
            {t("signin.recoveryStep.saveCta")}
          </Button>
        ) : null}
        <Button type="button" onClick={onAcknowledged}>
          {t("signin.recoveryStep.acknowledgeCta")}
        </Button>
      </div>
      {copyError ? (
        <p role="alert" className="text-xs text-destructive">{copyError}</p>
      ) : null}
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
  /**
   * Which artefact the user is holding: the code, or the exported key file (#755). One form with a
   * switch rather than two forms, because they end in the same place -- the root, checked against
   * the account's public key, and this device certified -- and a person holding either should not
   * have to find a second screen for it.
   */
  const [mode, setMode] = useState<"code" | "key">("code");
  const [code, setCode] = useState("");
  const [keyText, setKeyText] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  // The same guard `SignInDialog` holds, one level down and for the same reason: recovery is a
  // network round trip, and a user who closes the dialog while it is in flight must not be
  // signed in by its completion. Guarding only the parent does not cover this -- `onRecovered`
  // is called from here, after an await.
  const live = useRef(true);
  // Set on mount as well as cleared on unmount: StrictMode runs the cleanup once and then mounts
  // again, and a guard that is only ever cleared stays false - every recovery result after it was
  // dropped and the button never left "busy".
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function submit(): Promise<void> {
    const trimmed = (mode === "code" ? code : keyText).trim();
    if (!trimmed) return;
    // Text with no key in it is a paste to fix, not a wrong key: saying "not this account's key"
    // would send the user hunting for another file when the one they have is fine.
    if (mode === "key" && parseRecoveryKeyFile(trimmed) === null) {
      // Two labels is refused on purpose (see `parseRecoveryKeyFile`), and "no key found" would be
      // a strange thing to say about text that visibly holds two.
      setProblem(
        t(countRecoveryKeyLabels(trimmed) > 1 ? "signin.recoveryStep.severalKeys" : "signin.recoveryStep.noKeyFound"),
      );
      return;
    }
    setBusy(true);
    setProblem("");
    try {
      const unlocked =
        mode === "code"
          ? await recoverWithCode(server, token, trimmed, status, undefined, fetchImpl)
          : await recoverWithKey(server, token, trimmed, status, undefined, fetchImpl);
      if (!live.current) return;
      // Null is a wrong code or key, which is an ordinary thing for a person to do rather than an
      // error to render as a stack of relay wording.
      if (unlocked === null) {
        setProblem(t(mode === "code" ? "signin.recoveryStep.incorrectCode" : "signin.recoveryStep.wrongKey"));
        return;
      }
      onRecovered(unlocked);
    } catch (err) {
      if (!live.current) return;
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  return (
    <div className="grid gap-3 rounded-md border border-border bg-background p-4">
      <div>
        <h2 className="font-display text-sm font-semibold">{t("signin.recoveryStep.recoverTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("signin.recoveryStep.recoverBody")}
        </p>
      </div>
      {!showForm ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => { setMode("code"); setShowForm(true); }}>
              {t("signin.recoveryStep.recoverStartCta")}
            </Button>
            <Button type="button" variant="outline" onClick={() => { setMode("key"); setShowForm(true); }}>
              {t("signin.recoveryStep.useKeyCta")}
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
          {mode === "key" ? (
            <div className="grid gap-2">
              <Label htmlFor="signin-recovery-key">{t("signin.recoveryStep.keyLabel")}</Label>
              <Textarea
                id="signin-recovery-key"
                aria-label={t("signin.recoveryStep.keyAria")}
                className="min-h-24 resize-y font-mono text-xs"
                /* A key, not prose: no spell check, no autocorrect, and nothing for a password
                   manager to offer to save -- it came *out* of one. */
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                value={keyText}
                placeholder={t("signin.recoveryStep.keyPlaceholder")}
                onChange={(event) => setKeyText(event.target.value)}
              />
            </div>
          ) : (
          <div className="grid gap-2">
            <Label htmlFor="signin-recovery-code">{t("signin.recoveryStep.codeLabel")}</Label>
            <Input
              id="signin-recovery-code"
              aria-label={t("signin.recoveryStep.codeAria")}
              className="font-mono"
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
          )}
          {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
          <Button
            type="button"
            variant="link"
            size="xs"
            className="justify-self-start px-0"
            disabled={busy}
            onClick={() => { setMode(mode === "code" ? "key" : "code"); setProblem(""); }}
          >
            {t(mode === "code" ? "signin.recoveryStep.useKeyCta" : "signin.recoveryStep.useCodeCta")}
          </Button>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !(mode === "code" ? code : keyText).trim()}>
              {busy ? t("signin.recoveryStep.recoveringCta") : t("signin.recoveryStep.recoverCta")}
            </Button>
            {/* The busy label, announced: the focused button goes disabled, so its new words are not read. */}
            <span className="sr-only" role="status" aria-live="polite">{busy ? t("signin.recoveryStep.recoveringCta") : ""}</span>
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
