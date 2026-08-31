import { useEffect, useRef, useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { enrolDevice, type EnrolmentDeps } from "../relay/enrolment.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { JoinedServer } from "../store/context.js";
import { OFFICIAL_RELAY_URL, hasOfficialRelay } from "../platform/officialRelay.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { CredentialsStep, type Credentials } from "./signin/CredentialsStep.js";
import { RelayStep } from "./signin/RelayStep.js";
import { RelayCheckStep } from "./signin/RelayCheckStep.js";
import { hostOf } from "./signin/useRelayProbe.js";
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
 *
 * # Which relay, and when it is asked
 *
 * It used to be asked first, of everybody: a chooser with the official relay preselected and a
 * `Continue` button that probed it. That put a screen in front of the common path whose only
 * content was a decision already made, and in a build with no official relay it was a fieldset
 * with one radio in it. So the order is now by how often each is wanted — the official relay's
 * password form on open, and a small line at the foot of the dialog leading to
 * {@link RelayStep} for anyone who has their own.
 *
 * `probe` is the screen that replaces the chooser's `Continue`, not a screen that skips it: see
 * {@link RelayCheckStep} for why the probe stays even for an address the build itself carries.
 */
type Step =
  /** Probing a relay nobody typed: the official one on open, or `initialRelayUrl`. */
  | { kind: "probe"; relayUrl: string }
  /** The detour: type your own address. Also the *first* screen in a build with no official relay. */
  | { kind: "custom-relay" }
  | { kind: "credentials"; relayUrl: string }
  | { kind: "enrolling" }
  | { kind: "show-code"; server: JoinedServer; recoveryCode: string }
  | { kind: "recover"; server: JoinedServer; token: string; status: RecoveryStatusResponse }
  /**
   * `relayUrl` so that "Start again" starts again *here*.
   *
   * It used to restart at the chooser, which was the only screen there was; restarting at the
   * front door now would send somebody who typed their own relay, and whose enrolment then
   * failed, to the official one instead — silently discarding the one decision they had made,
   * under a button that says nothing about changing relay.
   */
  | { kind: "failed"; detail: string; relayUrl: string };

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
  /**
   * A relay that is already known, so there is nothing to ask.
   *
   * Used when re-authenticating a persisted membership whose credentials stopped working (see
   * `RelayAuthRequired`). It used to prefill the chooser's address box, which asked for a
   * `Continue` click on an address the user had never typed; it now goes straight to the probe.
   */
  initialRelayUrl?: string;
  /**
   * Overrides the build-time official relay.
   *
   * Only scenarios and tests pass it, and it exists because without it the *primary* path of
   * this dialog is unphotographable and untestable: `CADRE_OFFICIAL_RELAY_URL` is empty in a
   * development build and under vitest, so the screen nearly every real user meets first — the
   * official relay's own sign-in form — would never appear in a screenshot or a case.
   *
   * `""` is meaningful and not the same as omitting it: it pins the *self-hosted* build, where
   * there is no official relay to offer and the address box is the front door.
   */
  officialRelayUrl?: string;
}) {
  const t = useT();
  /*
   * The build's official relay, or the prop standing in for it.
   *
   * `official` is not `officialUrl !== ""` because the prop has three states and the constant
   * has two: omitted means "ask the build", and `""` passed deliberately means "this build has
   * none". Collapsing them would make a scenario unable to pose the self-hosted case.
   */
  const officialUrl = officialRelayUrl ?? OFFICIAL_RELAY_URL;
  const official = officialRelayUrl !== undefined ? officialUrl.trim() !== "" : hasOfficialRelay();

  /*
   * Read as a lazy initialiser, so it is evaluated once: a prop changing under a dialog that is
   * already open must not walk the user back to a screen they have moved past.
   */
  const [step, setStep] = useState<Step>(firstStep);

  /**
   * Where the dialog opens, in the order of how often each is wanted.
   *
   * A relay handed in wins over the official one: re-authenticating `relay.example.com` must not
   * offer to sign into the public server instead. The third case is every self-hosted fork and
   * every build until a distribution sets `CADRE_OFFICIAL_RELAY_URL` — with no official relay
   * there is no official screen, so the address box *is* the front door rather than a detour
   * from it.
   *
   * A function declaration rather than a constant so the `useState` above can reach it.
   */
  function firstStep(): Step {
    if (initialRelayUrl) return { kind: "probe", relayUrl: initialRelayUrl };
    if (official) return { kind: "probe", relayUrl: officialUrl };
    return { kind: "custom-relay" };
  }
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
      setStep({
        kind: "failed",
        relayUrl,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" aria-label={t("signin.dialog.aria")}>
        <DialogHeader>
          <DialogTitle>{t(TITLE_KEYS[step.kind])}</DialogTitle>
        </DialogHeader>

        {step.kind === "probe" ? (
          <RelayCheckStep
            relayUrl={step.relayUrl}
            fetchImpl={fetchImpl}
            onResolved={(relayUrl) => setStep({ kind: "credentials", relayUrl })}
          />
        ) : null}

        {step.kind === "custom-relay" ? (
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
              onClick={() => setStep({ kind: "probe", relayUrl: step.relayUrl })}
            >
              {t("signin.dialog.startAgain")}
            </button>
          </div>
        ) : null}

        <RelaySwitchFooter
          step={step}
          official={official}
          officialUrl={officialUrl}
          onUseCustom={() => setStep({ kind: "custom-relay" })}
          onUseOfficial={() => setStep({ kind: "probe", relayUrl: officialUrl })}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The one line at the foot of the dialog that changes which relay you are signing in to.
 *
 * Rendered by the dialog rather than by the steps, because *which* link belongs here is a fact
 * about the step machine, and because one implementation means one style: this is a small muted
 * line under the form, not a second button competing with it.
 *
 * Derived from the step rather than carried in it. Two things follow from that. Being on the
 * official relay is a property of the address, so a custom relay that happens to *be* the
 * official host correctly offers the way out rather than the way in. And a build with no
 * official relay has nothing to link to, so it shows nothing at all — an empty footer, not a
 * link to `""`.
 *
 * It stops at `enrolling`. From there on the relay has committed state — a registered device,
 * and on a first sign-in a provisioned recovery — so a link offering a different relay would be
 * offering to walk away from material only this machine holds. `failed` has "Start again" of its
 * own, which goes back to the front door.
 */
function RelaySwitchFooter({
  step,
  official,
  officialUrl,
  onUseCustom,
  onUseOfficial,
}: {
  step: Step;
  official: boolean;
  officialUrl: string;
  onUseCustom: () => void;
  onUseOfficial: () => void;
}) {
  const t = useT();
  if (step.kind !== "probe" && step.kind !== "credentials" && step.kind !== "custom-relay") {
    return null;
  }
  if (!official) return null;

  // Compared by host, so the probe's own normalisation cannot make the official relay look like
  // somebody else's: it hands back `${protocol}//${host}` and may have followed an upgrade, so
  // neither the trailing slash nor the scheme of the baked-in constant survives to be matched.
  const onOfficial =
    step.kind !== "custom-relay" && hostOf(step.relayUrl) === hostOf(officialUrl);

  return (
    <p className="pt-1 text-center text-xs text-muted-foreground">
      <button
        type="button"
        className="rounded underline underline-offset-4 hover:text-foreground focus-visible:[outline:2px_var(--ring-style,solid)_var(--ring,currentColor)] focus-visible:[outline-offset:2px]"
        onClick={onOfficial ? onUseCustom : onUseOfficial}
      >
        {onOfficial ? t("signin.dialog.useCustomRelay") : t("signin.dialog.useOfficialRelay")}
      </button>
    </p>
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
  // The probe is on the way to the password form and titled as such, deliberately: on the
  // official path it is the first thing the dialog shows, and a title of its own would flicker
  // to "Sign in" a moment later for no reader's benefit.
  probe: "signin.dialog.titleCredentials",
  "custom-relay": "signin.dialog.titleRelay",
  credentials: "signin.dialog.titleCredentials",
  enrolling: "signin.dialog.titleEnrolling",
  "show-code": "signin.dialog.titleShowCode",
  recover: "signin.dialog.titleRecover",
  failed: "signin.dialog.titleFailed",
} as const satisfies Record<Step["kind"], MessageKey>;
