/**
 * Scenarios for the sign-in and workspace dialogs.
 *
 * `AddWorkspaceDialog` had no scenario at all, which is why this redesign started with no
 * visual baseline to diff against. These cover the states that are hard to reach by hand and
 * easy to get wrong: an empty first run, each probe failure, the proof of work mid-solve, and
 * the two dead ends registration can legitimately produce.
 *
 * Kept in their own module rather than inlined into registry.tsx, which is already ~5000 lines.
 */

import type { ReactNode } from "react";
import { SignInDialog } from "../components/SignInDialog.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { RelayAuthRequired } from "../components/RelayAuthRequired.js";
import { CredentialsStep } from "../components/signin/CredentialsStep.js";
import { RelayStep } from "../components/signin/RelayStep.js";
import { RecoverWithCode } from "../components/signin/RecoveryStep.js";
import { AwaitApproval } from "../components/signin/AwaitApproval.js";
import { PhoneSignInStep } from "../components/signin/PhoneSignInStep.js";
import { ApproveSignInDialog } from "../components/signin/ApproveSignInDialog.js";
import { deviceKeyFingerprint } from "../crypto/device-sas.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { AltchaChallenge } from "@cadre/crypto/altcha";
import type { JoinedServer } from "../store/context.js";

/** A `fetch` that answers the sign-in routes from a table of paths. */
export function routedFetch(routes: Record<string, { status?: number; body?: unknown }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const answer = routes[url.pathname] ?? { status: 404, body: { error: "not found" } };
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      url: url.toString(),
      json: async () => answer.body,
      text: async () => JSON.stringify(answer.body ?? {}),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

/** Exported so registry.tsx can stub the same probe answer without a second copy of it. */
export const CADRE_VERSION = { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" };

/** A `fetch` that never answers, holding a probe mid-flight for the camera. */
function heldFetch(): typeof fetch {
  return (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
}

const CHALLENGE: AltchaChallenge = {
  algorithm: "SHA-256",
  challenge: "aa",
  maxnumber: 1000,
  // Far in the future so a screenshot is never a picture of an expired challenge.
  salt: "deadbeefdeadbeefdeadbeef?expires=4102444800&",
  signature: "bb",
};

/** Altcha deps frozen at a chosen state, so each screenshot is of one thing. */
export function altchaAt(state: "solving" | "ready" | "disabled" | "stale"): AltchaDeps {
  if (state === "disabled") {
    return { fetchChallenge: async () => null, solve: async () => ({ ok: true, payload: "P", number: 1 }) };
  }
  if (state === "solving") {
    return {
      fetchChallenge: async () => CHALLENGE,
      solve: (_challenge, onProgress) => {
        onProgress(0.42);
        // Never settles: holds the dialog mid-solve for the camera.
        return new Promise(() => {});
      },
    };
  }
  if (state === "stale") {
    return {
      fetchChallenge: async () => ({ ...CHALLENGE, salt: "deadbeef?expires=1&" }),
      solve: async () => ({ ok: true, payload: "PROOF", number: 7 }),
    };
  }
  return {
    fetchChallenge: async () => CHALLENGE,
    solve: async () => ({ ok: true, payload: "PROOF", number: 7 }),
  };
}

const SERVER: JoinedServer = {
  serverId: "https://relay.test#u-scenario",
  relayUrl: "https://relay.test",
  userId: "u-scenario",
  publicKey: "pub",
  secretKey: "sec",
  displayName: "Ada Lovelace",
  deviceId: "d1",
};

/**
 * The joiner, with a real device key so its short code is a real fingerprint.
 *
 * `userId` and `publicKey` are **deliberately the same values as the `settings-account-approvals`
 * scenario uses** for the same device, so the two screenshots show the *same* six digits. That is
 * the whole point of the pair: they are the two ends of one comparison, and a reader who saw
 * different numbers in them would reasonably conclude the mechanism was broken.
 *
 * The code is bound to the account as well as the key, so the ids have to agree for the digits to.
 * That binding is why the fixture cannot just reuse `SERVER`, whose `userId` is a different account.
 */
const AWAITING: JoinedServer = {
  ...SERVER,
  serverId: "http://relay.test#gui-scenario",
  relayUrl: "http://relay.test",
  userId: "gui-scenario",
  deviceId: "d-2",
  publicKey: "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=",
};

export const signInScenarioNodes: Record<string, ReactNode> = {
  /*
   * The screen the dialog now *opens* on, and the one nearly every real user meets first: the
   * official relay's own password form, with the way out to a custom relay as one small line
   * under it.
   *
   * The dialog rather than a step, because the footer line is the dialog's and because the point
   * of the shot is that no chooser stands in front of this. `officialRelayUrl` is pinned: a
   * development build has none, so without it this is the self-hosted screen below instead.
   */
  "signin-official-login": (
    <SignInDialog
      officialRelayUrl="https://relay.cadre.dev"
      fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION }, "/auth/config": { body: {emailVerificationRequired:false,localLoginEnabled:false,clerkEnabled:true} } })}
      onClose={() => {}}
      onSignedIn={() => {}}
      onPersist={() => {}}
    />
  ),

  /*
   * The official relay not answering, which is the state the auto-probe has to be able to fail
   * into. It is not a dead end: the sentence names the host, `Try again` re-probes, and the
   * footer still offers a relay of one's own -- three things a spinner alone would not.
   */
  "signin-official-unreachable": (
    <SignInDialog
      officialRelayUrl="https://relay.cadre.dev"
      fetchImpl={routedFetch({})}
      onClose={() => {}}
      onSignedIn={() => {}}
      onPersist={() => {}}
    />
  ),

  /*
   * The detour, as it is actually reached: the footer line clicked, so the address box arrives
   * with the way *back* to the official relay under it.
   */
  "signin-custom-relay": (
    <AutoClickText text="Use a custom relay">
      <SignInDialog
        officialRelayUrl="https://relay.cadre.dev"
        fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })}
        onClose={() => {}}
        onSignedIn={() => {}}
        onPersist={() => {}}
      />
    </AutoClickText>
  ),

  /* The address screen on its own, which is also the *first* screen of a self-hosted build. */
  "signin-relay-step": (
    <RelayStep fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })} onResolved={() => {}} />
  ),

  /*
   * The only sign-in scenario that passes no `officialRelayUrl`, and therefore the only one that
   * is about this *build* rather than about a hypothetical one.
   *
   * Everything above pins the prop, which makes them stable screenshots and makes them blind to
   * the define behind it: with `CADRE_OFFICIAL_RELAY_URL` reaching nothing, the state a
   * developer actually meets had no coverage at all. Under the scenarios server (`vite`, mode
   * development) this renders the dev fallback, so it fails if that fallback stops arriving.
   *
   * The probe is held open rather than answered, which is what makes the address visible: on the
   * happy path the define is spent in one `GET /version` and then the password form is all there
   * is to see. Holding it is not a contrivance -- it is the state of a first run against a relay
   * that is not up, which in dev is most of them.
   */
  "signin-relay-step-dev-default": (
    <SignInDialog
      fetchImpl={heldFetch()}
      onClose={() => {}}
      onSignedIn={() => {}}
      onPersist={() => {}}
    />
  ),

  "signin-relay-not-cadre": (
    <PreFailedRelayStep detail={{ "/version": { body: { hello: "world" } } }} url="https://example.com" />
  ),
  "signin-relay-unreachable": <PreFailedRelayStep detail={{}} url="https://nowhere.test" />,

  /*
   * The one refusal that is now a question. It has a scenario because the wording is the whole
   * of the feature: a user who reads it has to be able to decide, and "unencrypted connection"
   * is not something most people can price. What is on screen is the consequence.
   */
  "signin-relay-insecure": (
    <PreFailedRelayStep detail={{ "/version": { body: CADRE_VERSION } }} url="http://relay.internal" />
  ),

  "signin-credentials": (
    <CredentialsStep relayUrl="https://relay.test" onAuthenticated={() => {}} fetchImpl={routedFetch({})} />
  ),
  /* The warning outliving the click that accepted it: same form, one step later. */
  "signin-credentials-insecure": (
    <CredentialsStep relayUrl="http://relay.internal" onAuthenticated={() => {}} fetchImpl={routedFetch({})} />
  ),
  /*
   * The two boxes disagreeing. It has a scenario because the message is the only thing standing
   * between a typo and an account created with it -- a user who cannot see why the button is dead
   * will conclude the form is broken, so what is on screen has to say which field is at fault.
   */
  "signin-register-mismatch": (
    <AutoFill
      values={{
        email: "ada@example.com",
        "display name": "Ada Lovelace",
        password: "correct-horse",
        "confirm password": "correct-hors",
      }}
    >
      <CredentialsStep
        relayUrl="https://relay.test"
        initialMode="register"
        altchaDeps={altchaAt("ready")}
        onAuthenticated={() => {}}
        fetchImpl={routedFetch({})}
      />
    </AutoFill>
  ),
  /**
   * A password under the minimum, once the box has been left.
   *
   * The sibling of the mismatch shot and there for the same reason: `canSubmit` refuses, so the
   * button is grey, and before this message the form said nothing about which of the four rules it
   * was refusing. "I filled in everything and the button is grey" is the report that state
   * produces.
   */
  "signin-register-short-password": (
    <AutoFill
      values={{
        email: "ada@example.com",
        "display name": "Ada Lovelace",
        password: "horse",
        "confirm password": "horse",
      }}
    >
      <CredentialsStep
        relayUrl="https://relay.test"
        initialMode="register"
        altchaDeps={altchaAt("disabled")}
        onAuthenticated={() => {}}
        fetchImpl={routedFetch({})}
      />
    </AutoFill>
  ),
  "signin-register-solving": (
    <CredentialsStep
      relayUrl="https://relay.test"
      initialMode="register"
      altchaDeps={altchaAt("solving")}
      onAuthenticated={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),
  "signin-register-verified": (
    <CredentialsStep
      relayUrl="https://relay.test"
      initialMode="register"
      altchaDeps={altchaAt("ready")}
      onAuthenticated={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),
  /*
   * The create-account tab against the official relay, which is the only relay the hosted beta
   * terms and privacy notice describe (#753): the consent line sits above the button. Every other
   * register scenario uses `relay.test` with no official relay, and so shows no links -- which is
   * also what a self-hosted relay's form looks like.
   */
  "signin-register-official": (
    <CredentialsStep
      relayUrl="https://relay.test"
      officialRelayUrl="https://relay.test"
      initialMode="register"
      altchaDeps={altchaAt("ready")}
      onAuthenticated={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),
  "signin-register-no-proof": (
    <CredentialsStep
      relayUrl="https://relay.test"
      initialMode="register"
      altchaDeps={altchaAt("disabled")}
      onAuthenticated={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),
  "signin-register-stale-proof": (
    <CredentialsStep
      relayUrl="https://relay.test"
      initialMode="register"
      altchaDeps={altchaAt("stale")}
      onAuthenticated={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),

  /*
   * The joiner, waiting. Its code is a fingerprint of `AWAITING.publicKey`, so the key is a fixed
   * real one -- a generated keypair would change the six digits on every capture and review as a
   * diff, and a placeholder like "pub" would make the digits an artefact of the fixture rather than
   * of a key.
   *
   * `pollMs` is a minute, so the shot is not taken mid-request: at the real four seconds the capture
   * would sometimes land on the error line from a look that had nowhere to go.
   */
  "signin-await-approval": (
    <AwaitApproval
      server={AWAITING}
      onApproved={() => {}}
      claimImpl={async () => null}
      pollMs={60_000}
    />
  ),

  "signin-recover-device": (
    <RecoverWithCode
      server={SERVER}
      token="tok"
      onRecovered={() => {}}
      onSkipped={() => {}}
      fetchImpl={routedFetch({})}
    />
  ),

  /*
   * The same prompt, with the exported key file chosen instead of the code (#755). Reached by
   * clicking rather than posed, so the scenario proves the route is offered from the first screen.
   */
  "signin-recover-with-key": (
    <AutoClickText text="Use a recovery key instead">
      <RecoverWithCode
        server={SERVER}
        token="tok"
        onRecovered={() => {}}
        onSkipped={() => {}}
        fetchImpl={routedFetch({})}
      />
    </AutoClickText>
  ),

  "signin-phone-qr": (
    <PhoneSignInStep
      relayUrl="https://relay.test"
      deviceKind="desktop"
      onAuthenticated={() => {}}
      onBack={() => {}}
      startImpl={async () => ({
        deviceCode: "dev-scenario",
        userCode: "ABCD2345",
        verificationUrl: "https://relay.test/device?user_code=ABCD2345",
        intervalMs: 60_000,
        expiresAtMs: Date.now() + 600_000,
        keys: { publicKey: AWAITING.publicKey, secretKey: "sec" },
        keyFingerprint: deviceKeyFingerprint(AWAITING.publicKey),
      })}
      pollImpl={() => new Promise(() => {})}
    />
  ),

  "signin-phone-approve": (
    <ApproveSignInDialog
      server={SERVER}
      onClose={() => {}}
      initialReview={{
        userCode: "ABCD2345",
        request: {
          deviceKind: "desktop",
          devicePublicKey: AWAITING.publicKey,
          requestedFrom: "203.0.113.42",
          userAgent: "CadreDesktop/0.3 (Windows NT 10.0)",
          createdAt: "2026-12-08T00:00:00.000Z",
          expiresAt: "2026-12-08T00:10:00.000Z",
        },
      }}
    />
  ),

  "relay-auth-required": <RelayAuthRequired relayUrl="https://relay.test" />,
};

/** Renders the relay step with its error already on screen, by driving it through one probe. */
function PreFailedRelayStep({ detail, url }: { detail: Record<string, { status?: number; body?: unknown }>; url: string }) {
  return (
    <AutoSubmit>
      <RelayStep fetchImpl={routedFetch(detail)} initialUrl={url} onResolved={() => {}} />
    </AutoSubmit>
  );
}

/**
 * Types into fields by `aria-label` after mount, so a state that needs input can be photographed.
 *
 * The value goes in through `HTMLInputElement.prototype`'s own setter rather than by assignment:
 * React caches the last value it wrote on the node, so a direct `field.value = x` looks like no
 * change to it and the `input` event that follows is swallowed. Done here rather than by giving
 * `CredentialsStep` initial-value props, because a production prop that exists only for a
 * screenshot is a production prop somebody will eventually pass in earnest.
 */
function AutoFill({ values, children }: { values: Record<string, string>; children: ReactNode }) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        setTimeout(() => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (!setter) return;
          for (const [label, value] of Object.entries(values)) {
            const field = node.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
            if (!field) continue;
            setter.call(field, value);
            field.dispatchEvent(new Event("input", { bubbles: true }));
            /*
             * And then left, because filling several boxes in turn means leaving each one. Without
             * this, anything gated on blur -- the password minimum -- is unreachable from a
             * scenario, so the shot would show a state no user can be in. `focusout` and not
             * `blur`: React 17 delegates at the root and only the bubbling event reaches it.
             */
            field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
          }
        }, 0);
      }}
    >
      {children}
    </div>
  );
}

/**
 * Clicks a button by its text after mount, for a screen that is reached rather than posed.
 *
 * Polls rather than firing once, because the control it is after can arrive a render or two
 * late -- the footer link exists from first paint, but a shot of a screen *behind* a probe would
 * be a shot of whatever the probe had done by then. It gives up after a second so a scenario
 * whose label has been reworded fails as a missing screen rather than spinning forever.
 *
 * Searches the whole document rather than its own subtree, because the thing it is clicking is
 * inside a dialog and Radix portals that to `document.body`: scoping to `node` would find
 * nothing at all, silently, and photograph the unclicked screen.
 */
export function AutoClickText({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        const deadline = Date.now() + 1000;
        const tick = (): void => {
          const target = [...document.querySelectorAll("button")].find(
            (button) => button.textContent?.trim() === text,
          );
          if (target) {
            target.click();
            return;
          }
          if (Date.now() < deadline) setTimeout(tick, 16);
        };
        setTimeout(tick, 0);
      }}
    >
      {children}
    </div>
  );
}

/** Clicks the one submit button after mount, so the screenshot is of the result. */
function AutoSubmit({ children }: { children: ReactNode }) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        setTimeout(() => node.querySelector<HTMLButtonElement>("button[type='submit']")?.click(), 0);
      }}
    >
      {children}
    </div>
  );
}

export { SignInDialog, WorkspaceDialog };
/** Titles and blurbs for the sign-in scenarios, kept beside the registry that renders them. */
export const signInScenarioTitles: Record<string, string> = {
  "signin-official-login": "Sign in 1 - the official relay, straight away",
  "signin-official-unreachable": "Sign in 1 - the official relay did not answer",
  "signin-custom-relay": "Sign in 1b - a relay of your own",
  "signin-relay-step": "Sign in 1b - the address box on its own",
  "signin-relay-step-dev-default": "Sign in 1 - the official relay this build actually carries",
  "signin-relay-not-cadre": "Sign in 1 - not a CADRE relay",
  "signin-relay-unreachable": "Sign in 1 - unreachable",
  "signin-relay-insecure": "Sign in 1 - http, joinable with a warning",
  "signin-credentials": "Sign in 2 - email and password",
  "signin-credentials-insecure": "Sign in 2 - password over a cleartext relay",
  "signin-register-mismatch": "Register - the two passwords disagree",
  "signin-register-short-password": "Register - the password is under the minimum",
  "signin-register-solving": "Register - proof of work running",
  "signin-register-verified": "Register - proof of work done",
  "signin-register-official": "Register - the official relay, with its terms and privacy notice",
  "signin-register-no-proof": "Register - relay asks for no proof",
  "signin-register-stale-proof": "Register - proof expired",
  "signin-await-approval": "Waiting to be approved",
  "signin-phone-qr": "Sign in with your phone - QR and verification code",
  "signin-phone-approve": "Approve a sign-in on your phone",
  "signin-recover-device": "Recover this device",
  "signin-recover-with-key": "Recover this device (recovery key)",
  "relay-auth-required": "Relay sign-in required (the editor gate)",
};

export const signInScenarioDescriptions: Record<string, string> = {
  "signin-official-login":
    "No chooser: the password form for the relay this build carries, and one line out to your own.",
  "signin-official-unreachable":
    "The auto-probe failing. Named host, a retry, and the custom-relay line still there.",
  "signin-custom-relay":
    "The footer line followed: an address to type, and the way back to the official relay.",
  "signin-relay-step": "The same box without the dialog around it - a self-hosted build's front door.",
  "signin-relay-step-dev-default":
    "No prop, so this is the build-time define: a dev server probes its own proxied origin.",
  "signin-relay-not-cadre": "Something answered and it was not a relay - a different sentence from 'unreachable'.",
  "signin-relay-unreachable": "Nothing answered. The remedy is the address or the network, not the app.",
  "signin-relay-insecure":
    "A LAN or staging relay with no certificate: no longer a dead end, but continuing takes a second click.",
  "signin-credentials": "Email and password, with the create-account tab alongside.",
  "signin-credentials-insecure":
    "Derived from the URL, so it is also true for a cleartext server joined in an earlier session.",
  "signin-register-mismatch":
    "The confirmation is the client's own check - the relay never sees it, and the button stays dead until they match.",
  "signin-register-short-password":
    "Five characters, and the box has been left: the rule turns into a verdict rather than leaving a grey button unexplained.",
  "signin-register-solving": "The proof of work mid-search. There is nothing for a human to solve.",
  "signin-register-verified": "Solved, and the button is live.",
  "signin-register-official":
    "The hosted relay's beta terms and privacy notice, as the sentence the create-account click agrees to.",
  "signin-register-no-proof": "ALTCHA_HMAC_KEY unset on this relay: no proof, and nothing on screen about one.",
  "signin-register-stale-proof": "The challenge expired while the form was being filled in; retry is offered.",
  "signin-await-approval": "This machine's code, to compare against the machine approving it.",
  "signin-phone-qr": "QR code, copyable link, formatted user code, and device fingerprint shown together while polling.",
  "signin-phone-approve": "Signed-in phone reviewing the requesting desktop's kind, fingerprint, origin, and client before approving or denying.",
  "signin-recover-device": "An existing account on a new machine: the code, or continue without recovery.",
  "signin-recover-with-key": "The same prompt with the exported recovery key file pasted instead of a code.",
  "relay-auth-required": "A persisted server whose credentials stopped working - the state that needs a way back.",
};

/** Two relays, one connected with workspaces and one not, for the workspace dialog. */
