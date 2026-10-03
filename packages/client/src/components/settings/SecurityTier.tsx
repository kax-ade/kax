import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { TFunction } from "i18next";
import { useT } from "../../i18n/index.js";
import { describeRelayError } from "../../relay/errors.js";
import { switchToNormal, switchToSecure, type TierSwitchOutcome } from "../../relay/recovery-tier.js";
import type { JoinedServer } from "../../store/context.js";
import { ShowRecoveryCode } from "../signin/RecoveryStep.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";

/**
 * Which passphrase can reach this account's root, and the two buttons that change it.
 *
 * # Why the tier is stated even when nothing can be done about it
 *
 * The tier is a claim about what an attacker with a copy of the relay's database can do, and until
 * now every account was in the strong tier *by accident* rather than by choice -- the only thing
 * that ever wrapped a root was a recovery code. Sign-in now adds a password wrap when it can, which
 * is a real change in that claim, so a user who is never shown the tier would have their security
 * properties changed without being told. Naming it is the minimum; the buttons are the remedy.
 *
 * # Why the trade is spelled out rather than summarised
 *
 * "Secure is safer" is true and useless: it does not say what it costs, so a user picks the
 * reassuring word and then cannot add a machine. The honest pair of sentences is that normal tier
 * exposes the root to whatever an offline attack on the password can reach, and secure tier means
 * every new machine needs the code or another machine. Both are stated, and neither is hidden
 * behind a tooltip.
 *
 * # Why consent comes first for secure and not for normal
 *
 * Adopting secure tier hands the user a code they must keep, and the code is the only thing that
 * will open the account if every device is lost -- so the caveat has to be read *before* the write,
 * while the password still works. Adopting normal tier takes the password they are already typing
 * and adds a wrap; nothing is retired, so there is nothing to warn about beyond the trade named
 * above.
 */
export interface SecurityTierProps {
  server: JoinedServer;
  /** From `GET /auth/recovery/status`. `undefined` when the relay did not say -- see below. */
  secure?: boolean;
  /** The account's recovery public key, so the root can be checked before it is sealed. */
  expectedRecoveryPublicKey?: string;
  fetchImpl?: typeof fetch;
  /**
   * Injected for the reason `RegenerateRecoveryCode` gives: the real thing runs argon2id, and under
   * jsdom that hands tweetnacl a foreign-realm `Uint8Array` its `instanceof` check rejects. The
   * crypto is covered for real in `relay/recovery-tier.test.ts` under node; what this component
   * owns is the state machine -- that nothing is sent before consent, and that no code is shown for
   * a write that failed.
   */
  secureImpl?: typeof switchToSecure;
  normalImpl?: typeof switchToNormal;
}

type Stage =
  | { kind: "idle" }
  /** The caveat, shown before the write that mints a code. */
  | { kind: "consent" }
  /** Collecting the account password, which normal tier needs and this component does not hold. */
  | { kind: "password" }
  | { kind: "code"; code: string }
  | { kind: "adopted-normal" };

export function SecurityTier({
  server,
  secure,
  expectedRecoveryPublicKey,
  fetchImpl,
  secureImpl = switchToSecure,
  normalImpl = switchToNormal,
}: SecurityTierProps) {
  const t = useT();
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  /*
   * The tier as it is *now*, which stops being the prop the moment a switch succeeds.
   *
   * Raised in review: without this, acknowledging the recovery code returned to a screen still
   * rendering the prop and announcing "Normal tier" for an account that had just become secure --
   * a directly false security claim on the one screen a user consults to check it. The prop is the
   * server's answer when this row loaded; `switched` is what this component has since done to it,
   * and it wins because it is newer.
   */
  const [switched, setSwitched] = useState<boolean>();
  const tier = switched ?? secure;

  // The guard `RegenerateRecoveryCode` holds, for the same reason: a response landing after this row
  // has gone must not display a code into a tree nobody is looking at, which is a code the user
  // never saved for a wrap that is now live.
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  const input = {
    relayUrl: server.relayUrl,
    identity: server,
    usk: server.usk ?? server.recoverySecretKey,
    expectedRecoveryPublicKey,
  };

  function report(outcome: TierSwitchOutcome): void {
    switch (outcome.status) {
      case "secure":
        setSwitched(true);
        setStage({ kind: "code", code: outcome.code });
        return;
      case "normal":
        setSwitched(false);
        setStage({ kind: "adopted-normal" });
        return;
      case "raced":
        // The account *is* secure and does have a working code -- just not the one this call
        // generated. Saying so plainly beats showing a code that is already dead.
        setSwitched(true);
        setProblem(t("settings.securityTier.raced"));
        setStage({ kind: "idle" });
        return;
      case "no-usk":
        setProblem(t("settings.securityTier.noUsk"));
        setStage({ kind: "idle" });
        return;
      case "usk-mismatch":
        setProblem(t("settings.securityTier.uskMismatch"));
        setStage({ kind: "idle" });
        return;
    }
  }

  async function run(fn: () => Promise<TierSwitchOutcome>): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const outcome = await fn();
      if (!live.current) return;
      report(outcome);
    } catch (err) {
      if (!live.current) return;
      // No stage change: a failed write leaves the account where it was, and moving the UI on would
      // claim a tier the relay never accepted.
      setProblem(describeRelayError(err));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  if (stage.kind === "code") {
    return (
      <div className="grid gap-2">
        <p className="text-xs text-muted-foreground">{t("settings.securityTier.adoptedSecure")}</p>
        <ShowRecoveryCode recoveryCode={stage.code} onAcknowledged={() => setStage({ kind: "idle" })} />
      </div>
    );
  }

  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground" data-testid="tier-summary">
        {tierSummary(t, tier)}
      </p>

      {stage.kind === "adopted-normal" && (
        <p className="text-xs text-muted-foreground">{t("settings.securityTier.adoptedNormal")}</p>
      )}

      {stage.kind === "consent" && (
        <div className="grid gap-2 rounded-md border border-border p-2">
          <p className="flex items-start gap-1 text-xs">
            <TriangleAlert className="mt-0.5 size-3 shrink-0 text-destructive" aria-hidden />
            <span>{t("settings.securityTier.consent")}</span>
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy}
              // aria-label despite the visible text, so the accessible name does not change to
              // "Switching..." mid-request -- the same reason RegenerateRecoveryCode carries one.
              aria-label={t("settings.securityTier.secureAria")}
              onClick={() => void run(() => secureImpl(input, fetchImpl))}
            >
              {busy ? t("settings.securityTier.switching") : t("settings.securityTier.secure")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setStage({ kind: "idle" })}>
              {t("settings.securityTier.cancel")}
            </Button>
          </div>
        </div>
      )}

      {stage.kind === "password" && (
        <div className="grid gap-2 rounded-md border border-border p-2">
          <label className="grid gap-1 text-xs">
            <span>{t("settings.securityTier.passwordLabel")}</span>
            <Input
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">{t("settings.securityTier.passwordNote")}</p>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy || password === ""}
              aria-label={t("settings.securityTier.normalAria")}
              onClick={() => void run(async () => {
                const outcome = await normalImpl({ ...input, password }, fetchImpl);
                setPassword("");
                return outcome;
              })}
            >
              {busy ? t("settings.securityTier.switching") : t("settings.securityTier.normal")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setPassword(""); setStage({ kind: "idle" }); }}>
              {t("settings.securityTier.cancel")}
            </Button>
          </div>
        </div>
      )}

      {stage.kind === "idle" && (
        <div className="flex gap-2">
          {tier !== true && (
            <Button size="sm" variant="outline" aria-label={t("settings.securityTier.secureAria")} onClick={() => setStage({ kind: "consent" })}>
              {t("settings.securityTier.secure")}
            </Button>
          )}
          {tier !== false && (
            <Button size="sm" variant="outline" aria-label={t("settings.securityTier.normalAria")} onClick={() => setStage({ kind: "password" })}>
              {t("settings.securityTier.normal")}
            </Button>
          )}
        </div>
      )}

      {problem !== "" && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}

/**
 * The sentence for each tier, including the one for "the relay did not say".
 *
 * An unknown tier is **not** rendered as secure. "This relay did not tell me" and "this account's
 * password cannot reach its root" are different facts, and showing the stronger sentence for the
 * first would advertise a property nobody asserted -- on the one screen a user consults precisely
 * to find out what is true.
 */
function tierSummary(t: TFunction, secure: boolean | undefined): string {
  if (secure === undefined) return t("settings.securityTier.summaryUnknown");
  return secure ? t("settings.securityTier.summarySecure") : t("settings.securityTier.summaryNormal");
}
