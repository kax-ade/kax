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
import { ShowRecoveryCode, RecoverWithCode } from "../components/signin/RecoveryStep.js";
import type { AltchaDeps } from "../altcha/useAltcha.js";
import type { AltchaChallenge } from "../altcha/solve.js";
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

const CADRE_VERSION = { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" };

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

export const signInScenarioNodes: Record<string, ReactNode> = {
  "signin-relay-step": (
    <RelayStep
      fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })}
      officialRelayUrl="https://relay.cadre.dev"
      onResolved={() => {}}
    />
  ),
  "signin-relay-step-self-hosted": (
    <RelayStep fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })} officialRelayUrl="" onResolved={() => {}} />
  ),

  /*
   * The only relay-step scenario that passes no `officialRelayUrl`, and the only one that is
   * therefore about this *build* rather than about a hypothetical one.
   *
   * The two above pin the prop, which makes them stable screenshots and makes them blind to the
   * define behind it: with `CADRE_OFFICIAL_RELAY_URL` reaching nothing, the state a developer
   * actually met -- one radio and an empty box -- was the only state with no coverage at all.
   * Under the scenarios server (`vite --port 3100`, mode development) this renders the dev
   * fallback, so it fails if that fallback stops arriving.
   */
  "signin-relay-step-dev-default": (
    <RelayStep fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })} onResolved={() => {}} />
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

  "signin-recovery-code": <ShowRecoveryCode recoveryCode="ABCD-EFGH-JKLM-NPQR" onAcknowledged={() => {}} />,
  "signin-recover-device": (
    <RecoverWithCode
      server={SERVER}
      token="tok"
      onRecovered={() => {}}
      onSkipped={() => {}}
      fetchImpl={routedFetch({})}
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
  "signin-relay-step": "Sign in 1 - which relay",
  "signin-relay-step-self-hosted": "Sign in 1 - no official relay in this build",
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
  "signin-register-no-proof": "Register - relay asks for no proof",
  "signin-register-stale-proof": "Register - proof expired",
  "signin-recovery-code": "Recovery code (shown once)",
  "signin-recover-device": "Recover this device",
  "relay-auth-required": "Relay sign-in required (the editor gate)",
};

export const signInScenarioDescriptions: Record<string, string> = {
  "signin-relay-step": "Official relay or a typed URL; the probe runs before any password is asked for.",
  "signin-relay-step-self-hosted": "CADRE_OFFICIAL_RELAY_URL unset: the option is hidden, not shown pointing at nothing.",
  "signin-relay-step-dev-default":
    "No prop, so this is the build-time define: a dev server offers its own proxied origin.",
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
  "signin-register-no-proof": "ALTCHA_HMAC_KEY unset on this relay: no proof, and nothing on screen about one.",
  "signin-register-stale-proof": "The challenge expired while the form was being filled in; retry is offered.",
  "signin-recovery-code": "The one-time code, before anything continues.",
  "signin-recover-device": "An existing account on a new machine: the code, or continue without recovery.",
  "relay-auth-required": "A persisted server whose credentials stopped working - the state that needs a way back.",
};

/** Two relays, one connected with workspaces and one not, for the workspace dialog. */
