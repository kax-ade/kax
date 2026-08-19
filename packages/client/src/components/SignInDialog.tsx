import { useEffect, useRef, useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { enrolDevice, type EnrolmentDeps } from "../relay/enrolment.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { JoinedServer } from "../store/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { CredentialsStep, type Credentials } from "./signin/CredentialsStep.js";
import { RelayStep } from "./signin/RelayStep.js";
import { RecoverWithCode, ShowRecoveryCode } from "./signin/RecoveryStep.js";

/**
 * Joining a server: name it, prove who you are, enrol this device.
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
  | { kind: "show-code"; server: JoinedServer; recoveryCode: string }
  | { kind: "recover"; server: JoinedServer; token: string; status: RecoveryStatusResponse }
  | { kind: "failed"; detail: string };

export function SignInDialog({
  onClose,
  onSignedIn,
  onPersist,
  fetchImpl,
  altchaDeps,
  enrolmentDeps,
  initialRelayUrl,
  officialRelayUrl,
}: {
  onClose: () => void;
  onSignedIn: (server: JoinedServer) => void;
  /**
   * Save a server that is not finished being set up yet.
   *
   * Distinct from `onSignedIn`, which also selects the relay and closes the dialog. This one
   * only writes it down, so that key material minted on the server is never live there and
   * absent here. Defaults to `onSignedIn` for callers that do not care.
   */
  onPersist?: (server: JoinedServer) => void;
  fetchImpl?: typeof fetch;
  altchaDeps?: AltchaDeps;
  enrolmentDeps?: EnrolmentDeps;
  /** Pre-fills step one. Used when re-authenticating a relay that is already known. */
  initialRelayUrl?: string;
  /**
   * Handed straight to {@link RelayStep} — see the note on its own prop. Only scenarios and tests
   * pass it, and it is threaded through here rather than only there so that the *dialog* the corner
   * actually opens can be photographed offering the public server: a development build has no
   * official relay, so the state nearly every real user meets first is otherwise invisible.
   */
  officialRelayUrl?: string;
}) {
  const t = useT();
  const [step, setStep] = useState<Step>({ kind: "relay" });
  const knownServers = useSessionState((s) => s.servers);
  const addServer = useSessionState((s) => s.addServer);
  const ensureContextForServer = useSessionState((s) => s.ensureContextForServer);

  /*
   * Saving is not completing, and the default must not conflate them.
   *
   * `persist` runs unconditionally, including after the dialog is dismissed (see `enrol`), so
   * defaulting it to `onSignedIn` would make a cancelled sign-in select the relay and close
   * the dialog anyway -- exactly what the `live` guard exists to prevent. The default writes
   * the server to the store and nothing else.
   */
  const persist = onPersist ?? ((server: JoinedServer) => {
    addServer(server);
    ensureContextForServer(server);
  });

  /**
   * Completion is ignored once this dialog is gone.
   *
   * Inherited, and deliberately so. `LoginDialog` held this guard, `AddWorkspaceDialog`
   * inherited it when the rail's `+` became the only relay entry point, and its comment there
   * said it was "the only place left holding" it. This component replaced both, so it is that
   * place now — dropping the guard along with the files would have been an invisible
   * regression of somebody else's fix.
   *
   * The original reason was a device-flow poll that could not be told to stop. That flow is
   * gone, and the guard outlives it: `enrol` is still four awaits (login, device registration,
   * recovery status, provisioning), any of which can land after the user has dismissed the
   * dialog and walked away. Without it, cancelling still adds the server and switches context.
   */
  const live = useRef(true);
  /*
   * Re-armed on mount, not merely cleared on unmount, and the asymmetry is the whole bug.
   *
   * StrictMode mounts every component twice in development -- effect, cleanup, effect -- so a
   * hook that only ever writes `false` writes it during that rehearsal and never writes `true`
   * again. `useRef(true)` looks like it covers the second mount and does not: the ref survives
   * the replay, which is exactly what makes it useful here and exactly what makes it stale.
   *
   * The symptom is silent, which is why it stood: `enrol` returns at its first line, before it
   * sets the "Setting up this device..." step, so a correct sign-in leaves the credentials form
   * spinning with no error, no step change and no server added. Reported from a real session --
   * `POST /auth/login` answered 200 and no `POST /auth/devices` ever followed it.
   */
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function enrol(relayUrl: string, credentials: Credentials): Promise<void> {
    // The credential request that got us here is itself async, so it can resolve after the
    // user dismissed the dialog. Starting enrolment then would register a device and provision
    // recovery on the server for a sign-in that was cancelled -- server-side state with no
    // local counterpart, which is the shape of the lockout below.
    if (!live.current) return;
    setStep({ kind: "enrolling" });
    try {
      // A fresh keypair per enrolment. The relay identifies the *device* by this key, and the
      // secret half never leaves this machine.
      const keys = generateSigningKeyPair();
      /*
       * Key material this machine already holds for the same identity on the same relay.
       *
       * Without it `enrolDevice` always takes the "this device holds nothing" branch, so
       * re-authenticating a relay whose token merely expired would demand the recovery code
       * from someone who has never lost anything -- and "Continue without recovery" would then
       * write a server row with the USK dropped, turning an ordinary re-login into the loss it
       * was trying to avoid. Matched on relay *and* user, because signing in as somebody else
       * on the same relay must not inherit their keys.
       */
      const existing = knownServers.find(
        (server) => server.relayUrl === relayUrl && server.userId === credentials.userId,
      );
      const result = await enrolDevice(
        {
          relayUrl,
          token: credentials.token,
          userId: credentials.userId,
          displayName: credentials.displayName,
          refreshToken: credentials.refreshToken,
          keys: { publicKey: keys.publicKey, secretKey: keys.secretKey },
          existing: existing
            ? { usk: existing.usk, recoverySecretKey: existing.recoverySecretKey }
            : undefined,
        },
        enrolmentDeps,
        fetchImpl,
      );

      /*
       * Write the server down **unconditionally**, before the guard, and this ordering has
       * been wrong twice in opposite directions.
       *
       * By the time `enrolDevice` returns, the relay has committed everything: the device is
       * registered and, on a first sign-in, recovery is provisioned. Those are facts about the
       * server. Not recording them locally does not undo them -- it produces a device the
       * server believes is enrolled and a recovery setup whose one-time code exists nowhere,
       * so the next sign-in asks for a code that was never written down.
       *
       * The first version persisted only after "I saved it", which lost the material if the
       * user closed the code screen. The fix for *that* was `live`, which then lost the same
       * material whenever the dialog closed during the final await -- a narrower window with
       * an identical outcome. So the guard cannot cover this line. It covers what follows:
       * selecting the relay and completing the sign-in are the parts the user cancelled, and
       * they are the parts that are safe to skip. A server persisted and not selected is a
       * row in settings they can leave; material the relay has and the client does not
       * is unrecoverable.
       */
      persist(result.server);

      if (result.kind === "show-recovery-code") {
        if (!live.current) return;
        setStep({ kind: "show-code", server: result.server, recoveryCode: result.recoveryCode });
        return;
      }
      if (!live.current) return;
      if (result.kind === "needs-recovery-code") {
        setStep({
          kind: "recover",
          server: result.server,
          token: result.token,
          status: result.status,
        });
        return;
      }
      onSignedIn(result.server);
    } catch (err) {
      if (!live.current) return;
      setStep({ kind: "failed", detail: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" aria-label={t("signin.dialog.aria")}>
        <DialogHeader>
          <DialogTitle>{t(TITLE_KEYS[step.kind])}</DialogTitle>
        </DialogHeader>

        {step.kind === "relay" ? (
          <RelayStep
            fetchImpl={fetchImpl}
            initialUrl={initialRelayUrl}
            officialRelayUrl={officialRelayUrl}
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
            <span className="text-sm text-muted-foreground">{t("signin.dialog.enrolling")}</span>
          </div>
        ) : null}

        {step.kind === "show-code" ? (
          <ShowRecoveryCode
            recoveryCode={step.recoveryCode}
            onAcknowledged={() => onSignedIn(step.server)}
          />
        ) : null}

        {step.kind === "recover" ? (
          <RecoverWithCode
            server={step.server}
            token={step.token}
            status={step.status}
            fetchImpl={fetchImpl}
            onRecovered={(server) => onSignedIn(server)}
            onSkipped={() => onSignedIn(step.server)}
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
              {t("signin.dialog.startAgain")}
            </button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Keys, not titles, and `as const` so each stays a literal the `t` overloads accept.
 *
 * Resolving in this map would be resolving at whatever language was current when the module was
 * imported; the header reads it through `t` at render time instead, so it follows a language
 * change like everything else on screen.
 */
const TITLE_KEYS = {
  relay: "signin.dialog.titleRelay",
  credentials: "signin.dialog.titleCredentials",
  enrolling: "signin.dialog.titleEnrolling",
  "show-code": "signin.dialog.titleShowCode",
  recover: "signin.dialog.titleRecover",
  failed: "signin.dialog.titleFailed",
} as const satisfies Record<Step["kind"], MessageKey>;
