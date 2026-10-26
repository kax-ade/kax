import { useEffect, useRef, useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { deviceKindFor, enrolDevice, type EnrolmentDeps } from "../relay/enrolment.js";
import { usePlatform } from "../platform/context.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { JoinedServer } from "../store/context.js";
import { OFFICIAL_RELAY_URL, hasOfficialRelay } from "../platform/officialRelay.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { CredentialsStep, type Credentials } from "./signin/CredentialsStep.js";
import { RelayStep } from "./signin/RelayStep.js";
import { RelayCheckStep } from "./signin/RelayCheckStep.js";
import { RecoverWithCode, ShowRecoveryCode } from "./signin/RecoveryStep.js";
import { AwaitApproval } from "./signin/AwaitApproval.js";
import { Button } from "./ui/button.js";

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
  /**
   * The detour: type your own address. Also the *first* screen in a build with no official relay.
   *
   * `prefill` is the address already in play, when there is one — the relay handed in as
   * `initialRelayUrl`, or the one the previous screen was working on. Arriving here from a relay
   * that would not answer and finding an *empty* box would make the footer line a way to lose
   * the address rather than a way to correct it.
   */
  | { kind: "custom-relay"; prefill?: string }
  | { kind: "credentials"; relayUrl: string }
  | { kind: "enrolling" }
  /** A fallback only: the password could not be made to unlock the root (see `enrolDevice`). */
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
  approvalPollMs,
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
  /**
   * How often the approval screen re-checks. Only tests and screenshots pass it — a screenshot that
   * kept polling on the real interval would still be issuing requests when it was captured.
   */
  approvalPollMs?: number;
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
    return { kind: "custom-relay", prefill: initialRelayUrl };
  }
  const platformKind = usePlatform().kind;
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
      const existing = findExistingIdentity(knownServers, relayUrl, credentials.userId);
      const result = await enrolDevice(
        {
          relayUrl,
          deviceKind: deviceKindFor(platformKind),
          token: credentials.token,
          userId: credentials.userId,
          displayName: credentials.displayName,
          refreshToken: credentials.refreshToken,
          keys: { publicKey: keys.publicKey, secretKey: keys.secretKey },
          existing: existing
            ? { usk: existing.usk, recoverySecretKey: existing.recoverySecretKey }
            : undefined,
          // Present for a password sign-in and absent for every other route, which is what makes
          // this additive: enrolment guards each use of it, so a refresh-token re-auth behaves
          // exactly as it did before.
          password: credentials.password,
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
      <DialogContent aria-label={t("signin.dialog.aria")}>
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
            initialUrl={step.prefill}
            onResolved={(relayUrl) => setStep({ kind: "credentials", relayUrl })}
          />
        ) : null}

        {step.kind === "credentials" ? (
          <CredentialsStep
            relayUrl={step.relayUrl}
            officialRelayUrl={officialUrl}
            fetchImpl={fetchImpl}
            altchaDeps={altchaDeps}
            onAuthenticated={(credentials) => void enrol(step.relayUrl, credentials)}
          />
        ) : null}

        {step.kind === "enrolling" ? (
          <div className="flex items-center gap-3 py-6" role="status">
            <span className="h-2 w-2 animate-pulse rounded-full bg-primary-ink" aria-hidden />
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
          <div className="grid gap-3">
            {/*
              Two ways through, in the order most people will take them, and both on one screen.

              Approval is first because it is the one that needs nothing kept: a machine you are
              already signed in on can let this one in, whereas the code has to have been written
              down when the account was created. Presenting them as a choice rather than a fallback
              matters -- `enrolDevice` already checked for an approval and found none, so this screen
              is reached with *neither* available yet, and stacking them as "try this, else that"
              would suggest the code is a consolation prize for a failed approval.
            */}
            <AwaitApproval
              server={step.server}
              fetchImpl={fetchImpl}
              // Taken off the same bag the enrolment chain uses, rather than a prop of its own: a
              // test that stubbed one and not the other would have this screen polling a real relay
              // while the chain above it was fully faked.
              claimImpl={enrolmentDeps?.claimApproval}
              pollMs={approvalPollMs}
              // No `live` guard here: the same reasoning as `RecoverWithCode` applies, and
              // `AwaitApproval` holds its own -- it stops polling when it unmounts, so this can
              // only fire from a mounted tree.
              onApproved={(server) => onSignedIn(server)}
            />
            <RecoverWithCode
              server={step.server}
              token={step.token}
              status={step.status}
              fetchImpl={fetchImpl}
              onRecovered={(server) => onSignedIn(server)}
              onSkipped={() => onSignedIn(step.server)}
            />
          </div>
        ) : null}

        {step.kind === "failed" ? (
          <div className="grid gap-3" role="alert">
            <p className="text-sm text-destructive">{step.detail}</p>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="justify-self-start px-0"
              onClick={() => setStep({ kind: "probe", relayUrl: step.relayUrl })}
            >
              {t("signin.dialog.startAgain")}
            </Button>
          </div>
        ) : null}

        <RelaySwitchFooter
          step={step}
          official={official}
          officialUrl={officialUrl}
          onUseCustom={(prefill) => setStep({ kind: "custom-relay", prefill })}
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
 * Derived from the step rather than carried in it, so there is one rule rather than a flag that
 * can be set wrongly:
 *
 * | where you are | the line |
 * |---|---|
 * | the address box | "Sign in with the official relay", if the build has one — otherwise nothing |
 * | the official relay | "Use a custom relay" |
 * | any other relay | "Sign in with the official relay", or "Use a custom relay" if there is none |
 *
 * The last row is the one a review had to find. It used to be suppressed outright in a build with
 * no official relay, which stranded exactly one state: a self-hosted build re-authenticating a
 * persisted relay (`initialRelayUrl`) that has since stopped answering. The probe screen's only
 * control is "Try again", so with no line there was no way to reach the box and *correct the
 * address* — the dialog had to be closed and the entry point found again. Hence also the
 * `prefill`: the way out carries the address rather than discarding it.
 *
 * It stops at `enrolling`. From there on the relay has committed state — a registered device,
 * and on a first sign-in a provisioned recovery — so a link offering a different relay would be
 * offering to walk away from material only this machine holds. `failed` has "Start again" of its
 * own, which returns to the relay that failed.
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
  /** Carries the address the box should open with, when leaving a relay that has one. */
  onUseCustom: (prefill?: string) => void;
  onUseOfficial: () => void;
}) {
  const t = useT();
  if (step.kind !== "probe" && step.kind !== "credentials" && step.kind !== "custom-relay") {
    return null;
  }
  // Already there, and with nowhere else to go: a build with no official relay has no second
  // destination to offer from the box itself.
  if (step.kind === "custom-relay") {
    return official ? <Line onClick={onUseOfficial} label={t("signin.dialog.useOfficialRelay")} /> : null;
  }

  /*
   * Whether this *is* the official relay, by origin and not by host.
   *
   * Host alone was wrong, and a review was right about why: it makes `http://official-host` and
   * `https://official-host` the same relay, so someone who typed the official host over
   * cleartext and clicked through the warning would be told they were on the official relay and
   * offered no way back to the encrypted one. They are different origins and the difference is
   * the entire point of the warning they just dismissed.
   *
   * The one collapse that stays is the redirect `probeRelay` itself permits — http upgraded to
   * https on the same host (see the `landed`/`upgraded` check in relay/version.ts). A build that
   * baked an `http://` official URL would otherwise never match the `https://` origin the probe
   * hands back. Directional, deliberately: an https official relay is never matched by an http
   * step, which is the case above.
   */
  const here = relayOrigin(step.relayUrl);
  const officialOrigin = relayOrigin(officialUrl);
  const onOfficial =
    official &&
    (here === officialOrigin || here === officialOrigin.replace(/^http:/, "https:"));

  // On the official relay, out. On anything else, back to the official relay -- unless there is
  // none, in which case the way to the box is the only escape there is, and it takes the address
  // with it.
  if (onOfficial) return <Line onClick={() => onUseCustom()} label={t("signin.dialog.useCustomRelay")} />;
  if (official) return <Line onClick={onUseOfficial} label={t("signin.dialog.useOfficialRelay")} />;
  return <Line onClick={() => onUseCustom(step.relayUrl)} label={t("signin.dialog.useCustomRelay")} />;
}

/** The line itself, so the three branches above cannot disagree about how it looks. */
function Line({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <p className="pt-1 text-center text-xs text-muted-foreground">
      <button
        type="button"
        className="rounded underline underline-offset-4 hover:text-foreground focus-visible:[outline:2px_var(--ring-style,solid)_var(--ring,currentColor)] focus-visible:[outline-offset:2px]"
        onClick={onClick}
      >
        {label}
      </button>
    </p>
  );
}

/**
 * Key material this machine already holds for the identity that is signing in.
 *
 * # Why this is not just `relayUrl === relayUrl && userId === userId`
 *
 * Without any match, `enrolDevice` takes the "this device holds nothing" branch, so re-authenticating
 * a relay whose token merely expired demands the recovery code from someone who has never lost
 * anything -- and "Continue without recovery" then writes a server row with the root dropped, turning
 * an ordinary re-login into the loss it was trying to avoid.
 *
 * The exact-URL match misses a real case, observed on a real machine: **one relay reached at two
 * URLs is one account**. A gateway on `:8880` and a vite dev server on `:3000` in front of the same
 * services produced two memberships with the same `userId` and the same `recoveryPublicKey`, and the
 * second one held `usk: null` -- a duplicate identity manufactured out of a URL difference alone.
 *
 * So the fallback matches on the account's own cryptographic identity instead of on how it was
 * reached. `userId` is a cuid minted by one relay's database and `recoveryPublicKey` is an ed25519
 * key; two genuinely different relays agreeing on **both** is not something to design around, while
 * two spellings of one relay agreeing on both is the ordinary case. Requiring the public key as well
 * as the id is what makes that true -- an id alone could collide across relays in a way a key cannot.
 *
 * A membership with no `recoveryPublicKey` recorded is never matched this way: it predates the field,
 * so there is nothing to compare and inheriting on the id alone would be the collision this avoids.
 *
 * # What this does not fix
 *
 * The duplicate *row* still exists -- both memberships remain in the list, and `serverId` is still
 * keyed on `relayUrl`. Collapsing them needs the relay to expose an identity of its own (nothing in
 * `/version` does today) plus a migration of every stored `serverId`, since those key workspace pins,
 * per-server contexts and transcript pools. That is tracked as the remainder of this slice; this
 * removes the harm -- the crippled second membership -- rather than the duplication.
 */
export function findExistingIdentity(
  known: readonly JoinedServer[],
  relayUrl: string,
  userId: string,
): JoinedServer | undefined {
  const holdsRoot = (server: JoinedServer): boolean =>
    (server.usk ?? server.recoverySecretKey) !== undefined;

  /*
   * An exact match wins **only if it holds a root**, and that condition is the fix for the case
   * this function was written for rather than a refinement of it.
   *
   * Raised in review, and it is precisely the reported account: `:8880` held the root and `:3000`
   * held `usk: null`. Returning the exact row unconditionally hands back the empty one, the
   * fallback never runs, and signing in through `:3000` again reproduces the very half-identity
   * this exists to end. The first version did exactly that.
   */
  const exact = known.find((server) => server.relayUrl === relayUrl && server.userId === userId);
  if (exact && holdsRoot(exact)) return exact;

  // Only ever from a membership that actually holds something: inheriting an empty one would set
  // `existing` to a row with no root and take the same dead-end branch, more slowly.
  const candidates = known.filter(
    (server) => server.userId === userId && server.recoveryPublicKey !== undefined && holdsRoot(server),
  );
  const [first, ...rest] = candidates;
  if (first === undefined) return undefined;
  // Every candidate must agree on the key. Two rows claiming this id with *different* recovery keys
  // is a state this cannot reason about -- it is the "two identities" confusion itself -- so it
  // declines rather than guessing which one to carry forward.
  if (rest.some((server) => server.recoveryPublicKey !== first.recoveryPublicKey)) return undefined;
  return first;
}

/*
 * Not `sameAccount`, and the difference is not an oversight.
 *
 * `sameAccount` compares two rows that both already carry a recovery key, which is what deciding
 * whether *stored* rows are one account requires. Here the incoming side has no key yet -- the
 * status read that produces one has not happened, because this is what decides what to send *into*
 * enrolment -- so there is nothing to compare it against and the test has to be one-sided. What the
 * two share is the trust decision: a matching `userId` plus a recovery key is treated as one
 * account. `store/context.ts` states the reasoning and its limits once, for both.
 *
 * They meet immediately afterwards: `persist(result.server)` reaches `addServer` with a row whose
 * `recoveryPublicKey` came from the relay's status, at which point `sameAccount` can and does fold
 * it onto the row this function inherited from.
 */

/**
 * `${protocol}//${host}`, which is what `probeRelay` hands back and so what a step holds.
 *
 * Its own helper rather than `hostOf`: the scheme is load-bearing here (see `onOfficial`), and a
 * raw address that has not been through the probe -- `officialUrl` straight from the define --
 * may be a bare host, which `new URL` refuses.
 */
function relayOrigin(raw: string): string {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return `${url.protocol}//${url.host}`;
  } catch {
    return raw.trim();
  }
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
