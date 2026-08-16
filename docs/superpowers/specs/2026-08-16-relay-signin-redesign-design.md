# Relay sign-in and the join/create workspace dialog

Design for [#135](https://github.com/AlayaCapybara/gear-cadre/issues/135), plus the
Altcha proof-of-work gate on registration that was added to the issue's scope after it
was filed.

## 1. The problem

Three surfaces have grown apart:

- **Sign-in** is a device flow behind a rail footer button (`LoginPanel.tsx`, 562
  lines, hosted in three places).
- **Joining a workspace** is a different dialog (`AddWorkspaceDialog.tsx`), reachable
  only *after* you are signed in.
- **The relay URL** is a free-text field with a `http://localhost:7878` placeholder
  (`LoginPanel.tsx:414`). Nothing configures a default.

A first-run user must therefore know a URL before the app will show them anything, and
must understand that "sign in" and "get a workspace" are separate errands. They are not:
nobody signs in to a relay for its own sake.

Registration is also unprotected beyond a rate-limit bucket. `POST /auth/register` is
open signup (`POST /invites` is a 410 tombstone precisely because user invites were
replaced by open signup), and the only cost to an attacker is one HTTP request per
account.

## 2. The shape of the answer

**One door, and signing in is a step inside walking through it.**

The rail's `+` opens a workspace dialog. The dialog's left pane lists the relays you
have and the workspaces on them; its right pane creates or joins. If you have no
relays, the left pane's `+ Add a relay…` is the only thing you can press, and it leads
to a sign-in dialog that ends by putting you back where you were with a relay selected.

## 3. Entry point

`WorkspaceRail` renders the dashed **`+`** unconditionally, signed out included. The
footer "sign in" button is removed.

This preserves the D5/D6 rule recorded at `WorkspaceRail.tsx:35` — exactly one relay
entry point, and relay chrome absent rather than disabled when there is no account. The
rule is unchanged; only the door's label and destination move. `RelayControls`,
`AccountMenu` and the rest stay absent with zero accounts.

The `AppShell` login gate overlay (`AppShell.tsx:346`) **stays**, and this paragraph used to
say it went.

The argument for deleting it was that a relay context with no usable account is unreachable
from the new UI, because you cannot select a relay you are not signed in to. That is wrong,
and an independent review caught it: an account can be *persisted and no longer valid*.
Tokens expire, a device is revoked, an account is deleted on the relay, settings are restored
onto a new machine. In each case the app boots straight into a relay context whose
credentials do not work, and with no gate that is a blank editor and nothing to press.

What changed instead is what the gate contains. It used to *be* the sign-in form; it is now
`RelayAuthRequired` -- a sentence naming the state and a button that opens the same dialog
the rail opens, pre-filled with the relay in question. One implementation of sign-in reached
from two places, rather than two implementations.

## 4. `WorkspaceDialog`

Replaces `AddWorkspaceDialog`. Two panes.

### 4.1 Left — relays and their workspaces

One group per persisted relay account: display name, host, and a connection dot. Under
each, that account's org workspaces, each with a pin toggle. This absorbs today's
separate Pin section — the left pane answers *what do I already have*, the right pane
answers *get me something new*.

Selecting a relay (clicking its header) targets the right pane. Selecting a workspace
activates it and closes the dialog. Pinning is a toggle on the row and does not close.

The last row is **`+ Add a relay…`** → opens `SignInDialog`.

Workspace lists come from the context's existing org tree. A relay whose context is not
connected shows its pinned workspaces from persisted settings and a "not connected"
note rather than an empty list — a disconnected relay is not an empty relay, and
rendering it as one is how the current UI loses people.

### 4.2 Right — `Create` | `Join`

Tabs. Disabled with an explanatory empty state ("Add a relay to create or join a
workspace") when there are zero accounts or none is selected.

- **Create** — name → `controller.createWorkspace`, unchanged, then auto-pin as today.
- **Join** — in this issue, only the existing invite-code field. Public workspace
  discovery and acceptable invitations are [#136](https://github.com/AlayaCapybara/gear-cadre/issues/136);
  the tab is built to hold them but ships with one control.

## 5. `SignInDialog`

Two steps, its own modal, opened from the left pane.

### 5.1 Step one — the relay

Two choices: **Use the official relay** or **Enter a URL**.

The official relay comes from a build-time constant (§8). When it is unset the option is
hidden rather than shown pointing at a dead host, so dev builds do not offer a broken
first choice.

Advancing probes `GET /version` and distinguishes three failures rather than showing one
generic error, because the remedies are different:

| Outcome | What the user is told |
|---|---|
| Transport failure (DNS, TLS, refused, timeout) | "Couldn't reach `<host>`." — check the address or the network |
| 2xx but not a CADRE `/version` body | "`<host>` isn't a CADRE relay." |
| Valid body, `minClientVersion` > this build | "This relay needs a newer CADRE. You have `<v>`, it needs `<v>`." |
| Valid body, compatible | advance to step two |

A 404 is treated as *not a CADRE relay*: an origin old enough to lack `/version` is
also old enough to lack everything else this flow needs.

### 5.2 Step two — credentials

`Sign in` and `Create account` tabs.

**Sign in** — email + password → `POST /auth/login`. The credential is an **email**, not
a username: `loginRequest{Email, Password}` (`accounts_writes.go:281`). Login accepts any
non-empty password, deliberately, so passwords set under an older policy still work.

**Create account** — email, display name, password (≥ 8), and an Altcha proof of work
(§7) → `POST /auth/register`. `registerRequest` is `{Email, Password, DisplayName}`
(`accounts_writes.go:237`) and gains an `altcha` field.

Register returns `{userId, emailVerificationRequired}` and **no token**. So the two tabs
end differently:

- `emailVerificationRequired: false` → auto-login with the credentials just entered, then
  the enrolment chain (§5.3).
- `emailVerificationRequired: true` → a terminal "check your email" state. Login answers
  403 until the link is clicked, so there is nothing to poll and nothing to auto-advance
  to. The dialog offers "I've verified — sign in" which switches to the Sign in tab with
  the email prefilled.

### 5.3 What must not change: the enrolment chain

Password login replaces **only where the bearer token comes from**. Everything
`LoginPanel.tsx` does after the token is behaviour that must survive:

1. `POST /auth/devices` — register the ed25519 device public key.
2. `getRecoveryStatus`; if unprovisioned, `buildProvisioning` + `provisionRecovery` and
   show the one-time recovery code.
3. If provisioned but this device has no USK, offer recover-with-code.
4. `fulfilMissingWraps` for devices missing a wrap.
5. `addRelayAccount` + `ensureContextForAccount` + `setActiveScope`.

**This is the primary risk in the whole change.** The crypto identity is independent of
the login method, and the easy failure is to rewrite the panel around a password form and
quietly lose the USK or recovery half — a bug that does not show up until someone loses a
device months later.

Mitigation is structural, not diligence: steps 1–4 move **unchanged** into a new module
`src/relay/enrolment.ts` (`enrolDevice`, `fulfilMissingWraps`) and a new component
`RecoveryStep.tsx` carrying the recovery UI verbatim. The device-flow code in
`LoginPanel.tsx` is deleted; the recovery code is *moved*, reviewed as a move, and
covered by tests that fail if the chain is skipped.

## 6. `GET /version`

New unauthenticated route on `cadre-api`, added to the Caddy `@api` matcher
(`deploy/caddy/Caddyfile:52`).

```json
{ "product": "cadre", "apiVersion": "0.1.0", "minClientVersion": "0.1.0" }
```

`product` is the constant string `"cadre"` — the marker that makes "is this a CADRE
relay" answerable. Versions are the API's own build version and the oldest client build
it will serve.

Both are package constants in `internal/server`, bumped by hand. Deriving them from
build metadata is a separate concern and would leak more than this endpoint should say.

Comparison is a three-part numeric semver compare on the client side. A client whose
`BUILD_VERSION` is the `"dev"` fallback (`platform/buildVersion.ts:16`) or is otherwise
unparseable **passes** the check: an unversioned developer build refusing to talk to its
own relay would be a self-inflicted outage, and the check exists to explain a real
incompatibility to a real user, not to enforce anything. A relay that omits
`minClientVersion` also passes.

**Why not reuse what exists.** `/health` is deliberately excluded from both public Caddy
matchers (`Caddyfile:55-60`) and deliberately carries no version string
(`internal/server/health.go:19`: "no versions, no hostnames"). Publishing it reverses two
explicit decisions at once. `/.well-known/jwks.json` is public and would prove the origin
serves an Ed25519 JWKS, but cannot answer the compatibility question.

`/version` is a client-facing compatibility contract on a public path; `/health` is an
ops probe on a private one. Keeping them separate leaves the health endpoint's discipline
intact. `/version` still says as little as it can: a product marker and two version
strings, no hostnames, no build metadata, no dependency status. It joins `ExemptPaths`
alongside `/health` so a first-run probe cannot be rate-limited into looking like an
unreachable relay.

## 7. Altcha on registration

### 7.1 Why, and what it is

Registration is open signup behind a shared rate-limit bucket. A proof-of-work gate makes
each account cost CPU time rather than one request, which is the cheapest useful defence
that adds no third-party service, no tracking, and no accessibility barrier.

[ALTCHA](https://altcha.org) is the protocol: the server issues a signed challenge, the
client searches for an integer whose hash matches, and the server verifies with two hash
computations. It is not a puzzle a human solves — there is nothing to see but a progress
bar.

### 7.2 Wire format (ALTCHA v1)

Implemented faithfully so the format stays interoperable.

Challenge, `GET /auth/altcha/challenge`:

```json
{
  "algorithm": "SHA-256",
  "challenge": "<hex sha256(salt + number)>",
  "maxNumber": 1000000,
  "salt": "<24 hex chars>?expires=<unix seconds>&",
  "signature": "<hex hmac-sha256(key, challenge-hex-string)>"
}
```

Solution, base64 of the same object with `number` filled in and `signature`/`challenge`
echoed back, submitted as the `altcha` field of the register body.

Three details that are easy to get wrong and are pinned by tests:

- The salt carries its own expiry as a query parameter and **always ends in `&`**,
  upstream's guard against parameter splicing.
- The digest is over `salt + decimal(number)` using the *final* salt, delimiter included.
- The HMAC is over the **hex challenge string's bytes**, not the raw digest.

### 7.3 Build, not buy

`internal/altcha`, new package, standard library only
(`crypto/sha256`, `crypto/hmac`, `crypto/subtle`, `encoding/hex`, `encoding/base64`,
`net/url`).

This matches the discipline `go.mod` already documents at length: the repo hand-rolls
EdDSA JWT signing rather than taking a JOSE library, and takes third-party code for
`coder/websocket` on the stated ground that RFC 6455 is "a protocol, not a parser".
ALTCHA v1 verification is a base64 decode, a JSON parse, two hashes and two constant-time
compares — squarely on the parser side of that line. `altcha-lib-go` would be a
dependency, a `/v2` module path decision, and an Argon2/Scrypt surface we would not use.

Comparisons go through `crypto/subtle.ConstantTimeCompare`, matching upstream's
`VerifySolutionSafe` rather than its default string equality.

### 7.4 Replay is the part the library does not solve

Upstream verification is stateless: a solved payload verifies as many times as it is
submitted, until its salt expires. That defeats the purpose — an attacker solves once and
registers freely for the whole TTL window.

So solutions are single-use, enforced **inside the register transaction** that already
exists:

```sql
CREATE TABLE "AltchaSolution" (
    "saltHash"  text PRIMARY KEY,
    "expiresAt" timestamp(3) NOT NULL
);
CREATE INDEX ON "AltchaSolution" ("expiresAt");
```

`INSERT` inside `Writer.Do`'s transaction; a unique violation is a replay and answers
400. Because it shares the account-creation transaction, a register that fails for any
other reason does not burn the solution, and a solution cannot be consumed twice even by
simultaneous requests. Expired rows are deleted opportunistically on insert — a table
whose every row expires in ten minutes does not need a scheduled job.

The stored key is a SHA-256 of the salt, not the salt: it is enough to detect reuse and
leaves nothing usable in the table.

### 7.5 Configuration, and the honest default

New env var `ALTCHA_HMAC_KEY`, following the `config.go` idiom (constant, struct field,
`read()` + validation in `Load`, assembly).

- **Set** → `GET /auth/altcha/challenge` is served and `POST /auth/register` **requires**
  a valid, unused solution.
- **Unset** → the challenge route answers the same 501 `notServedHere` as any route this
  service does not serve, and register does not require a solution.

Opt-in rather than on-by-default is a real trade-off and worth stating plainly: it means
a deployment that never sets the key has no proof-of-work gate. The alternative —
generating a key when none is configured — produces a gate that silently stops working
across a restart or a second replica, which is worse than no gate because it looks like
one. Making the key explicit makes the protection explicit. `deploy/.env.example` sets it
with an explanation, and the dev compose file leaves it off so local registration stays a
single request.

A minimum key length (32 bytes) is validated at load, since an HMAC key short enough to
guess makes the signature decorative.

### 7.6 Client side

No new dependency, and not the official widget: it is a styled web component that would
fight the app's design system and add bundle weight the budget would notice.

The search loop runs in a Web Worker — `worker-src 'self' blob:` is already permitted
(`tauri.conf.json:15`) — so a second or two of hashing does not freeze the dialog. The UI
is a progress bar and three states: solving, solved, failed. `SubtleCrypto.digest` is
available in both the Tauri webview and the web build.

The worker is a plain module worker under `src/workers/`, and the solver's pure core is
exported separately so it can be unit-tested without a worker at all.

## 8. The official relay URL

A Vite `define`, next to the existing two at `vite.config.ts:161`:

```js
CADRE_OFFICIAL_RELAY_URL: JSON.stringify(process.env.CADRE_OFFICIAL_RELAY_URL ?? ""),
```

Consumed with the established idiom — `declare const` in the one module that reads it,
`| undefined`, and a `typeof … === "undefined"` guard so vitest without the define still
works (`platform/index.ts:5`, `platform/buildVersion.ts:2`). Empty string means unset,
and unset hides the option.

## 9. Decomposition

New modules, each with one purpose:

| Module | Purpose |
|---|---|
| `internal/altcha/` (Go) | challenge creation, solution verification. No HTTP, no database. |
| `src/relay/version.ts` | probe a URL, return a discriminated result |
| `src/relay/accounts.ts` | `login`, `register`, `fetchAltchaChallenge` |
| `src/relay/enrolment.ts` | the device-key + recovery chain, moved |
| `src/altcha/solve.ts` | pure solver core |
| `src/workers/altcha.worker.ts` | worker wrapper around it |
| `src/components/SignInDialog.tsx` | two-step host |
| `src/components/signin/RelayStep.tsx` | step one |
| `src/components/signin/CredentialsStep.tsx` | step two |
| `src/components/signin/RecoveryStep.tsx` | recovery UI, moved |
| `src/components/WorkspaceDialog.tsx` | two-pane host |
| `src/components/workspace/RelayList.tsx` | left pane |
| `src/components/workspace/CreateJoinTabs.tsx` | right pane |

`LoginPanel.tsx`, `LoginDialog.tsx` and `AddWorkspaceDialog.tsx` are deleted once their
consumers move.

## 10. Testing

**Go.** `internal/altcha` unit tests: a solution round-trips; a tampered number, salt,
signature or algorithm fails; an expired salt fails; the salt delimiter and HMAC input
match the pinned vectors from §7.2. Handler tests: challenge shape; register refuses a
missing, malformed, expired, or replayed solution; register succeeds and the solution is
then unusable; the route 501s with no key configured. `/version` returns the marker and
is exempt from the rate limiter.

**Client unit.** The solver finds the number the server planted and reports failure past
`maxNumber`. `probeRelay` maps each failure to its distinct outcome. `enrolDevice` runs
the full chain — the test that fails if the recovery half is dropped.

**Scenarios and e2e.** `AddWorkspaceDialog` has no scenario today, so this redesign has
no visual baseline; new scenarios cover the workspace dialog signed out, with one relay
and with several, each sign-in step, all three probe failures, the Altcha solving and
solved states, and the "check your email" terminal state. Screenshots are read before any
claim that this renders.

## 11. Out of scope

- Public workspaces and join requests (#136), QR / mobile device approval (#137), invite
  links (#138).
- Retiring the server's `/auth/device/*` routes. The desktop stops using them; they stay
  served for #137 and for any other client.
- Credential storage. The ed25519 secret key, USK, recovery secret and refresh token sit
  in plaintext `localStorage` under `cadre.settings` (`store/store.ts:366`) even in the
  packaged app. This change neither improves nor worsens that, and it should be its own
  issue.

## 12. What implementation changed about this design

Recorded here rather than silently edited above, because the reasons are the useful part.

**The `AppShell` gate stays** (§3, rewritten). The claim that an auth-expired relay context
was unreachable was simply false.

**`maxnumber` is lower-case** (§7.2). Written as `maxNumber` here originally, from upstream's
Go port, which has it wrong. `altcha-lib`'s own `Challenge` type is the authority and the
official widget reads that spelling.

**The relay probe refuses more than the design said.** It also rejects cleartext to anything
but loopback *after* following redirects, and both credential routes send
`redirect: "error"`. Vetting where `/version` landed constrains nothing about where
`/auth/login` lands, and `fetch` re-sends a body on 307/308.

**The account is persisted before the recovery code is acknowledged** (§5.3). The relay has
already committed the provisioning by then, so a dismissed dialog would otherwise leave the
server believing recovery exists while this device has nothing — a lockout caused by closing
a window. `LoginPanel` got this right and the first implementation of the move lost it, which
is a fair verdict on §5.3's claim that extracting the chain was sufficient mitigation: the
step that went missing was in the component half, not the extracted half.

**`useAltcha` carries more states than "solving, solved, failed"** — a challenge expires while
the form is being filled in, and that is `stale`, with a retry.

**Deliberately not done.** Proofs are not bound to a deployment identifier, so two relays
sharing an `ALTCHA_HMAC_KEY` would each accept one submission of the same solution. The
mitigation is not sharing keys, which `.env.example` requires; binding the issuer into the
HMAC input would enforce it rather than ask for it, is invisible on the wire, and is worth
doing separately.
