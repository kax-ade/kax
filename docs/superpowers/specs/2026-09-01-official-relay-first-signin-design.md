# Official relay first: sign-in without a relay chooser

**Date:** 2026-09-01
**Status:** implementing. The flow below is the one the request specified; what this document
adds is where the probe goes, what happens in a build with no official relay, and which screen
owns the footer link.

## Problem

Opening the sign-in dialog today lands on a chooser: two radio buttons, "Join the public
server" or "Paste an invite link or address", and a `Continue` button that probes whichever is
selected. Only then does the email/password form appear.

That chooser is a tax on the common case. Nearly every user wants the official relay, the
official radio is preselected, and the only thing the screen asks of them is to press
`Continue` on a decision that was already made for them. The self-hosted case — the reason the
chooser exists — is rare, and it is the one that deserves the extra screen.

The chooser also disappears entirely when `CADRE_OFFICIAL_RELAY_URL` is unset (every
self-hosted fork), which leaves one radio and a text box: a fieldset with nothing to choose.

## Shape

Three screens, reached in the order that matches how often each is wanted:

```
                       ┌──────────────────────────┐
  open the dialog ───▶ │ official relay sign-in   │  (probe, then email + password)
                       │                          │
                       │ ---- use a custom relay  │◀── small line at the bottom
                       └──────────┬───────────────┘
                                  │ clicked
                                  ▼
                       ┌──────────────────────────┐
                       │ enter a relay address    │  (probe on Continue)
                       │                          │
                       │ ---- use the official …  │
                       └──────────┬───────────────┘
                                  │ probe says ok
                                  ▼
                       ┌──────────────────────────┐
                       │ custom relay sign-in     │  (email + password)
                       │                          │
                       │ ---- use the official …  │
                       └──────────────────────────┘
```

Every screen after the first keeps a way back to the official relay, and the official screen
keeps a way out to a custom one. Neither is a dead end.

### The probe does not go away

`probeRelay` is the step immediately before a password is typed: it refuses a non-CADRE
origin, an incompatible version, and cleartext to anything but loopback (with a second-click
consent path for a LAN or staging relay). Skipping it for the official relay would drop the
version gate — an out-of-date app would fail at `POST /auth/login` with whatever the relay
said, instead of "this needs at least 0.4.0".

So the official screen still probes. It just probes **on mount** rather than on a click. In
practice the user sees a one-line "Checking…" for as long as one `GET /version` takes and then
the login form. If the probe fails they get the same sentence they get today, plus a `Try
again` and the custom-relay link — so a wedged official relay is not a trap.

That makes the auto-probe a reusable screen rather than an official-relay special case, which
is what `initialRelayUrl` wants too: re-authenticating a relay already in the store
(`RelayAuthRequired`) currently prefills the address box and asks for a `Continue` click on an
address the user never typed. It now probes that relay and goes straight to the password.

### Steps

```ts
type Step =
  | { kind: "probe"; relayUrl: string }        // auto-probe, then credentials
  | { kind: "custom-relay" }                   // type an address, probe on Continue
  | { kind: "credentials"; relayUrl: string }
  | { kind: "enrolling" }
  | { kind: "show-code"; … }                   // unchanged
  | { kind: "recover"; … }                     // unchanged
  | { kind: "failed"; … }                      // unchanged
```

Initial step:

| condition | first screen |
|---|---|
| `initialRelayUrl` given | `probe` that relay |
| an official relay is baked in | `probe` the official relay |
| neither | `custom-relay` |

The third row is the self-hosted fork, and it is the reason the flow cannot simply *be*
"official first": with no official relay there is no official screen, and the address box has
to be the front door. It also has no footer link, because there is nowhere to link to.

### The footer line

Rendered by `SignInDialog` below the step content, not by the steps, because which link
belongs there is a fact about the step machine. It is derived rather than carried in the step:

- `probe`/`credentials` on the official relay → "Use a custom relay"
- `probe`/`credentials` on any other relay, and `custom-relay` → "Sign in with the official
  relay" — only when a build has one
- everything from `enrolling` onwards → nothing. Enrolment has committed state on the relay;
  offering a different relay under it would be offering to abandon it.

One `<button>` styled as a small underlined line, centred, muted.

## Components

- **`useRelayProbe`** (new, `components/signin/useRelayProbe.ts`) — the probe state machine
  lifted verbatim out of `RelayStep`: the `attempt` generation counter that drops a probe whose
  address has since been retyped, the cleartext consent pair (`insecure` + `continueInsecure`,
  which re-probes rather than resolving the URL it was holding, because the first probe returns
  before the body is read), and `explain`. Two callers now need all of it, and duplicating it
  would duplicate the two bugs the counter exists to prevent.
- **`RelayStep`** (rewritten) — the custom-relay address screen. Loses the radio group, the
  `officialRelayUrl` prop, and the `legend`; keeps the input, the errors and the consent
  warning. The `Label` it always had but never rendered is now real.
- **`RelayCheckStep`** (new) — auto-probes one URL. Renders only transient states: checking,
  the failure with `Try again`, or the cleartext consent. On success the parent moves on, so it
  never renders a resolved state.
- **`SignInDialog`** — the new step machine and the footer. `CredentialsStep` is untouched.

## Strings

Removed: `signin.relayStep.legend`, `.officialAria`, `.officialLabel`, `.customAria` — the
radios they named are gone. `customLabel` survives as the input's label.

Added:

| key | en |
|---|---|
| `signin.dialog.titleCheck` | "Connecting" |
| `signin.dialog.useCustomRelay` | "Use a custom relay" |
| `signin.dialog.useOfficialRelay` | "Sign in with the official relay" |
| `signin.relayStep.checkingRelay` | "Contacting {{host}}…" |
| `signin.relayStep.retryCta` | "Try again" |

`zh-CN` mirrors all five; its type is `typeof` the English catalog, so a missing one is a
compile error rather than a runtime fallback.

## Testing

Unit (`vitest`, where no official relay is defined — so the default first screen is
`custom-relay` and every existing `SignInDialog` case keeps working unchanged):

- `RelayStep`: the seven existing cleartext/consent cases, minus the one that switched to the
  official radio (there is no radio), which becomes a `SignInDialog` case instead.
- `SignInDialog`, new: opens straight on the official login when a build has one; the footer
  line reaches the address screen; the address screen links back to official; a standing
  cleartext warning is dropped when the footer changes relay; a failing official probe offers
  `Try again` and does not strand the user; no footer at all once enrolment starts.
- `RelayCheckStep`: probes on mount without a click; a failure is recoverable.

e2e: `virtual-server.spec.ts` (the dev server *does* define an official relay, so this walk
now starts at the login form) and the `signin-relay-step-dev-default` scenario assertion in
`scenarios.spec.ts` (the radio it looks for is gone; what it must still prove is that the
build's define reaches the screen — now as the relay being contacted).

Scenarios: `signin-relay-step` and `signin-relay-step-self-hosted` collapse into one, since
without the official option they were always the same screen. New: the official login as it
opens, the official probe failing, and the custom-relay entry page with its link back.
