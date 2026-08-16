import { useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { enrolDevice, type EnrolmentDeps } from "../relay/enrolment.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { CredentialsStep, type Credentials } from "./signin/CredentialsStep.js";
import { RelayStep } from "./signin/RelayStep.js";
import { RecoverWithCode, ShowRecoveryCode } from "./signin/RecoveryStep.js";

/**
 * Adding a relay account: pick a relay, prove who you are, enrol this device.
 *
 * Replaces `LoginPanel` and `LoginDialog`. The device flow it used is gone from the desktop
 * (the server keeps `/auth/device/*`; its return as a QR flow is its own issue), and what
 * remains from that file is the enrolment chain, which moved wholesale into relay/enrolment.ts.
 *
 * The steps are a small state machine rather than a wizard component, because the last two
 * steps are conditional on what the relay says about recovery — most sign-ins never see them.
 */
type Step =
  | { kind: "relay" }
  | { kind: "credentials"; relayUrl: string }
  | { kind: "enrolling" }
  | { kind: "show-code"; account: PersistedRelayAccount; recoveryCode: string }
  | { kind: "recover"; account: PersistedRelayAccount; token: string; status: RecoveryStatusResponse }
  | { kind: "failed"; detail: string };

export function SignInDialog({
  onClose,
  onSignedIn,
  fetchImpl,
  altchaDeps,
  enrolmentDeps,
  initialRelayUrl,
}: {
  onClose: () => void;
  onSignedIn: (account: PersistedRelayAccount) => void;
  fetchImpl?: typeof fetch;
  altchaDeps?: AltchaDeps;
  enrolmentDeps?: EnrolmentDeps;
  /** Pre-fills step one. Used when re-authenticating a relay that is already known. */
  initialRelayUrl?: string;
}) {
  const [step, setStep] = useState<Step>({ kind: "relay" });

  async function enrol(relayUrl: string, credentials: Credentials): Promise<void> {
    setStep({ kind: "enrolling" });
    try {
      // A fresh keypair per enrolment. The relay identifies the *device* by this key, and the
      // secret half never leaves this machine.
      const keys = generateSigningKeyPair();
      const result = await enrolDevice(
        {
          relayUrl,
          token: credentials.token,
          userId: credentials.userId,
          displayName: credentials.displayName,
          refreshToken: credentials.refreshToken,
          keys: { publicKey: keys.publicKey, secretKey: keys.secretKey },
        },
        enrolmentDeps,
        fetchImpl,
      );

      if (result.kind === "show-recovery-code") {
        setStep({ kind: "show-code", account: result.account, recoveryCode: result.recoveryCode });
        return;
      }
      if (result.kind === "needs-recovery-code") {
        setStep({
          kind: "recover",
          account: result.account,
          token: result.token,
          status: result.status,
        });
        return;
      }
      onSignedIn(result.account);
    } catch (err) {
      setStep({ kind: "failed", detail: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" aria-label="add a relay">
        <DialogHeader>
          <DialogTitle>{titleFor(step)}</DialogTitle>
        </DialogHeader>

        {step.kind === "relay" ? (
          <RelayStep
            fetchImpl={fetchImpl}
            initialUrl={initialRelayUrl}
            onResolved={(relayUrl) => setStep({ kind: "credentials", relayUrl })}
          />
        ) : null}

        {step.kind === "credentials" ? (
          <CredentialsStep
            relayUrl={step.relayUrl}
            fetchImpl={fetchImpl}
            altchaDeps={altchaDeps}
            onAuthenticated={(credentials) => void enrol(step.relayUrl, credentials)}
          />
        ) : null}

        {step.kind === "enrolling" ? (
          <div className="flex items-center gap-3 py-6" role="status">
            <span className="h-2 w-2 animate-pulse rounded-full bg-primary" aria-hidden />
            <span className="text-sm text-muted-foreground">Setting up this device...</span>
          </div>
        ) : null}

        {step.kind === "show-code" ? (
          <ShowRecoveryCode
            recoveryCode={step.recoveryCode}
            onAcknowledged={() => onSignedIn(step.account)}
          />
        ) : null}

        {step.kind === "recover" ? (
          <RecoverWithCode
            account={step.account}
            token={step.token}
            status={step.status}
            fetchImpl={fetchImpl}
            onRecovered={(account) => onSignedIn(account)}
            onSkipped={() => onSignedIn(step.account)}
          />
        ) : null}

        {step.kind === "failed" ? (
          <div className="grid gap-3" role="alert">
            <p className="text-sm text-destructive">{step.detail}</p>
            <button
              type="button"
              className="text-sm underline underline-offset-4"
              onClick={() => setStep({ kind: "relay" })}
            >
              Start again
            </button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function titleFor(step: Step): string {
  switch (step.kind) {
    case "relay":
      return "Add a relay";
    case "credentials":
      return "Sign in";
    case "enrolling":
      return "Setting up";
    case "show-code":
      return "Save your recovery code";
    case "recover":
      return "Recover this device";
    case "failed":
      return "Something went wrong";
  }
}
