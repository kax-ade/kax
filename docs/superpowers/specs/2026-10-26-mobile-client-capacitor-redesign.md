# Mobile client, redesigned: Capacitor 8 around the phone shell that main already has

**Date:** 2026-10-26
**Status:** design, not implemented
**Issue:** #140
**Supersedes, for implementation:** [2026-08-08-mobile-client-capacitor-design.md](./2026-08-08-mobile-client-capacitor-design.md)
(the branch `worktree-mobile-capacitor`, tip `78b7322`). That document stays as the record of
*why Capacitor*; this one says *what to build* against `main` as it stands at `6d941b34`.

## Owner decisions this design takes as given (#140, 2026-10-26)

1. **v1 is foreground-only.** The app connects while it is open. No background sessions, no push.
2. **Secure storage is a mobile-only seam.** Desktop and the browser build keep what they have.
3. **CORS allows only the mobile app's own origins** — added to the existing allow-list, no wildcard.

## What changed since the branch, and why this is a redesign rather than a rebase

The branch built a phone app from scratch: a four-screen stack
(`workspaces → projects → sessions → chat`), its own chat screen around `TranscriptView`, its own
login around `LoginPanel`. Since then `main` has done three things that move the centre of gravity:

| The branch relied on | `main` today |
| --- | --- |
| A phone UI that did not exist | **#1349 shipped one**: `src/mobile/MobileShell.tsx`, a drawer (workspace switcher, machine `<select>`, New chat, search, chat list) around the desktop's own `SessionPanel` / `DraftPanel` / `ForkDraftPanel`. It boots through `mobile.html` → `src/mobile/main.tsx` without the workbench. |
| `TranscriptView`, `selectPendingApproval` | Deleted. `components/transcript/*` (assistant-ui), `permissionBarState`, `AgentQuestionCard`, lazy round history (#1238) — all already rendered on the phone because `MobileShell` mounts `SessionPanel` whole. |
| `LoginPanel` + device flow, `openBrowser` / `onLogin` props | Deleted. `SignInDialog` + `components/signin/*` sign in in-page, no browser hop. `RelayAuthRequired` and the drawer's Sign in row already dial after sign-in. |
| `PersistedRelayAccount` in a sync `localStorage` blob | `JoinedServer`, persisted through an **async `CredentialStore`** on the `Platform` (`store/credentials.ts:24`), with an `external` flag that stops the store writing `servers` to `localStorage` itself. |
| `packages/relay` (TypeScript, Prisma) | Deleted. `services/api` (Go). |
| No CORS anywhere | `deploy/caddy/Caddyfile:61-74` and `deploy/nginx/…conf:41-56` carry an exact-match allow-list for the desktop origins. |

So the phone **UI** problem is solved on `main`, for the browser. What Capacitor adds is no longer
screens; it is a **native target for the shell that exists**: a third `Platform`, a build mode, a
native project, and the handful of things a store app needs that a PWA does not.

### What carries over from the branch, and what does not

| Branch piece | Fate |
| --- | --- |
| The *decision*: Capacitor 8 over Tauri mobile and React Native | **Kept**, reasoning unchanged (see the 2026-08-08 spec). |
| `capacitor.config.ts` (`appId dev.cadre.mobile`, `webDir dist/capacitor`, `androidScheme https`, no hostname, no port) | **Kept**, versions bumped. |
| Vite `capacitor` mode, `mobileEntryAsIndex` (`enforce: "post"`), `mobileDevRoot` | **Kept**, rebuilt on today's `vite.config.ts`. |
| `platform.capacitor.ts` | **Rewritten** against today's `Platform` (`credentials`, `config`, async `openExternal`, optional `notifications`). |
| `DeviceKind` gains `"mobile"` | **Kept**, re-targeted from Prisma to Go + generated Rust. |
| Safe-area fallback `var(--safe-area-inset-*, env(…))` (commit `78b7322`) | **Kept** — ported into `mobile.css`. |
| Android hardware Back via `@capacitor/app` | **Kept**, redefined for a drawer rather than a stack (below). |
| `nav.ts` stack, four screens, `chrome.tsx`, `ConnectionDot`, `ChatScreen` | **Dropped.** `MobileShell` is the phone UI; a second one would drift. |
| `sessions.ts` (`assignSessionsToProjects`), `isPathInside` | **Dropped.** The drawer uses `useSidebarTree`, the same grouping the desktop sidebar uses. A project-first view is a UI question for later, not a Capacitor one. |
| `approvals.ts` extraction, `TranscriptView.scrollRef` | **Dropped**; the code they patched is gone, and `SessionPanel` is reused whole. |
| The scenarios-harness guards in `e2e/_ready.ts` | Independent of mobile; take separately if still wanted. |

## Architecture

### One phone shell, two targets

```
mobile.html → src/mobile/main.tsx → MobileShell
                │
                ├─ CADRE_TARGET=web        → webPlatform        (PWA, served by the relay)
                └─ CADRE_TARGET=capacitor  → capacitorPlatform  (iOS / Android app)
```

`src/mobile/main.tsx:52` currently says `const platform = webPlatform` — "always the web platform,
whatever the build target". That line becomes the only target switch in the mobile entry:
`CADRE_TARGET === "capacitor" ? capacitorPlatform : webPlatform`. Everything after it — settings,
`resolveCredentials`, `adoptCredentials`, store, engine, controller, `bootConnect`, `MobileShell` —
is shared and unchanged. The desktop entry and `platform/index.ts` keep selecting between Tauri and
web as today; `capacitorPlatform` is only reachable from the mobile entry, so no Capacitor module
enters the desktop graph.

`Platform.kind` widens to `"tauri" | "web" | "capacitor"`. Callers that switch on `kind` must be
audited in the implementation plan; the expectation is that most ask `hasLocalDaemon` or
`localDaemon` instead and need nothing.

### `capacitorPlatform`

| Member | Capacitor | Why it differs from web |
| --- | --- | --- |
| `hasLocalDaemon` / `localDaemon` | `false` / `null` | A phone is never a machine (v1). |
| `credentials` | **`createSecureCredentialStore`** — below | Owner decision 2. |
| `config` | `createLocalConfigStore` (as web) | Settings, themes and scope memory are not secret. |
| `getAppVersion` | `App.getInfo().version` via `@capacitor/app` | The bundle has a real store version; `BUILD_VERSION` is the web build's. |
| `openExternal` | `Browser.open` via `@capacitor/browser`; rejects on failure | `window.open` inside a Capacitor webview does nothing or replaces the app's own document. Sign-in no longer needs it, but links in transcripts, docs and the account pages still do. |
| `themeReader` / `exportTheme` | as web | — |
| `notifications` | **absent** | Foreground-only (decision 1). The notifier exists to pull a user back to a backgrounded app; there is none. |

Native plugin imports stay dynamic, with the web behaviour as fallback, so the module remains
importable from Vitest and from the scenarios harness (the branch's pattern, which worked).

### Secure credential storage (mobile only)

The seam the 2026-08-08 spec said was "not a small change" now exists: `CredentialStore` is async
and `external: true` already tells the store not to persist `servers` to `localStorage` (the
desktop's `~/.cadre` store uses exactly this). The phone implements the same interface:

- **Backend:** `@aparajita/capacitor-secure-storage` (8.0.1 on npm today, Capacitor 8) — iOS
  Keychain, Android Keystore-wrapped storage. `@capacitor/preferences` is **not** an option: it is
  `UserDefaults` / `SharedPreferences`, plaintext. If the plan finds the plugin unfit, the fallback
  is a ~100-line in-repo Capacitor plugin over Keychain / `EncryptedSharedPreferences`; the
  interface does not change.
- **Shape:** one item per account, keyed by `(relayUrl, userId)`, holding the whole `JoinedServer`
  plus the `signedOut` flag that `LoadedAccount` carries. Splitting secret from non-secret fields
  buys nothing here — the non-secret fields are not read before `load()` resolves anyway — and
  would reintroduce the two-copies disagreement `credentials.ts` was written to remove.
  An index item lists the keys, since Keychain enumeration differs per platform.
- **Keychain accessibility:** `AfterFirstUnlockThisDeviceOnly` on iOS — excluded from backups and
  device migration, which is the backup exposure the 2026-08-08 spec raised. Android Keystore keys
  are non-exportable by construction; the storage is excluded from auto-backup in the manifest.
- **Uninstall is not a sign-out on iOS.** Keychain items outlive the app, and `ThisDeviceOnly`
  governs migration, not deletion. A reinstall must start signed out, so the store keeps an
  install marker in the webview's own storage (which *is* deleted on uninstall); on boot, a
  missing marker wipes the app's Keychain namespace before `load()` and then writes the marker.
- **No silent fallback to `localStorage`.** `resolveCredentials` (`credentials.ts:126`) catches any
  `load()` failure and returns `external: false`, after which `mobile/main.tsx:58` hands the store
  no credential backend and every later sign-in writes its secrets to `localStorage`. That
  fallback is right for the desktop; on the phone it would quietly undo decision 2. The Capacitor
  entry therefore treats a secure-store failure as fatal for persistence: the app still runs, but
  it keeps accounts **in memory only**, tells the user that sign-in will not be remembered, and
  never writes `servers` to `localStorage`. Desktop and browser keep today's behaviour.
- **Migration:** none. No released phone build has ever written `localStorage`, and for the
  reason above the phone does not migrate a `localStorage` copy into the Keychain either.
- **Sign-out matches the desktop exactly** (`cadred/src/paths.rs:2195`, `store.ts:3944`): drop
  the `refreshToken`, set `signedOut`, and **keep** `secretKey`, `usk` and the recovery keys. Those
  keys are what archive grants are sealed to (#180), so deleting them would lose the account's
  archives without any error until a transcript was opened. The refresh token is also revoked
  on the relay before it is dropped, as `cadre logout` does (`logout_verb.rs:238`). A best-effort
  revoke that fails still signs out locally.
- **The phone shell needs a Sign out action.** `MobileShell` has Sign in but no way to leave an
  account (it mounts no `ServerMenu`, and nothing calls `removeServer`). Add one to the drawer's
  workspace section: tear down the connection, then call `removeServer` and the credential
  sign-out. This is required for the storage contract to be usable, and it helps the PWA too.

Desktop and the browser build are untouched (decision 2). The browser's `localStorage` exposure is
already documented in `platform.web.ts` and stays a known limitation of the PWA, which the docs
should say plainly once the app exists as the alternative.

### Device kind

`enrolment.ts:162` sends `kind: "desktop", name: "desktop"` from every GUI build, the PWA
included. The app should register as a phone. Three sites move **in one PR**, because the
column is a bare `text` and the Go switch is the only guard (`accounts_writes.go:425-426`):

1. `packages/protocol/src/relay.ts:689` — `DeviceKind` gains `"mobile"`; regenerate
   `crates/cadre-protocol/src/generated.rs` (never hand-edit it).
2. `services/api/internal/server/accounts_writes.go` — both `deviceStartRequest.valid()` and
   `deviceRegisterRequest.valid()` accept `"mobile"`. Extend
   `TestDeviceStartRefusesAnInventedDeviceKind`'s neighbourhood with an accepts-mobile case for
   each switch, and confirm red without the change.
3. `enrolment.ts` — derive `kind` from the platform (`capacitor → "mobile"`) and send a useful
   `name` (the device model from `@capacitor/device` if adopted, else `"phone"`), since
   `DeviceApprovals.tsx:192` shows `name || kind`.

The PWA sends `"web"` instead of `"desktop"` (owner, 2026-10-26), in the same PR. `"web"` is
already a valid kind, so that half needs no server change.

### CORS (decision 3)

The packaged app's webview origins are **`capacitor://localhost`** (iOS) and
**`https://localhost`** (Android, from `androidScheme: "https"`). Both are added — one line per
origin, as the Caddyfile's comment requires — to `@cors_origin` and `@cors_preflight` in
`deploy/caddy/Caddyfile`, and to the origin map in `deploy/nginx/relay.example.com.conf`. Nothing
else changes: same methods, same headers, bearer tokens only. `Caddyfile.lan` and `web.Caddyfile`
have no CORS block today and get none.

The section comment changes from "CORS, for the desktop app" to cover both apps, and should state
the one property that is new: `https://localhost` is not unique to CADRE — any page a developer
serves on `https://localhost` matches it. That is acceptable for the same reason the list is safe
at all (no cookies, no ambient credentials; reading a response grants nothing `curl` lacks), but it
is the reason the nginx vhost's `Access-Control-Allow-Credentials true` should be **dropped** in
the same change rather than extended to a non-unique origin.

**One CORS owner per hop.** The nginx vhost proxies to Caddy (`relay.example.com.conf:16-18`), and
both add `Access-Control-Allow-Origin` (`Caddyfile:74`, nginx `:93`). nginx has no
`proxy_hide_header` for it, so in that chained setup a real (non-preflight) response carries the
header **twice**, which browsers reject even when both values match. Preflight still works,
because nginx answers it without forwarding, so this looks like a relay bug when it is not. That
defect exists today for the desktop origins. Step 1 fixes it by having nginx
`proxy_hide_header` the upstream `Access-Control-*` and `Vary`, so the outer hop is the only
one that answers. The test is a real `GET /auth/...` with a mobile `Origin` sent through the whole
chain, not just a preflight. The `Vite dev server` origin for the
phone (port 3200 on the branch) is **not** added: phone development runs against a dev stack whose
proxy is same-origin, or uses the native app pointed at the dev server via `server.url`.

The WebSocket ingress (`/relay/v1`) does not check `Origin` (`internal/relay/server.go:497-516`) and
is unaffected. That is why a CORS miss shows up as a *partial* failure — socket fine, `/auth/*`
refused — and the device checklist below tests for exactly that shape.

### Foreground-only, made honest (decision 1)

The relay does not buffer session streams; the daemon replays a re-attaching viewer from `fromSeq`.
So "foreground-only" needs no server work, but it does need the client to notice that the
foreground came back:

Each of the following was checked against the transport and found missing:

- **Resume needs its own bounded check, not the heartbeat.** iOS suspends the webview's timers in
  the background and kills its sockets soon after. The only liveness check is the heartbeat
  (`relay-ws-socket.ts:83-85`, a probe every 25s that declares the socket dead 20s later), and
  `probe()` (`:759`) does nothing unless the socket is `ready` and no probe is already
  outstanding. Calling it on resume would still leave up to 20s of "connected" with nothing
  arriving, and would do nothing at all for a suspended connect attempt or a backoff timer.
  Add `resume()` to the relay socket, called from `App.addListener("resume")` and, in the PWA, from
  `visibilitychange`, which has the same problem in iOS Safari. Behaviour by state:
  - **ready:** send a probe with a **short deadline (~3s)**, replacing any probe already
    outstanding.
  - **connecting:** abandon the attempt and redial.
  - **backing off:** cancel the timer and redial now.

  A failed probe takes the existing reconnect path.
- **A reconnect does not replay today — the client must re-attach.** On a socket reconnect,
  `relay-client.ts:456` re-joins rooms and refetches grants, but sends no `session.attach`.
  Ordinary disconnects are deliberately kept from the controller (`:397`), and the controller
  re-attaches with `fromSeq` only on an engine-level `disconnected` (`controller.ts:2571`). So after
  a background a viewer gets new events and **permanently misses everything emitted while it was
  suspended**. The fix is a transport `reconnected` event that the controller handles exactly as it
  handles a redial: queue every attached session on `pendingResume` and re-attach from
  `resumeSeq`. The same event lets the connection indicator show reconnecting, which it does not
  do today for a blip. This bug affects the desktop and the PWA too, so it goes in step 2.
- **A WebRTC data channel that looks open can be stale.** `relay-client.ts:469` deliberately keeps
  an open channel across a relay reconnect, and `send` prefers it (`:750`). After a background, or a
  switch between Wi-Fi and cellular, the relay can answer while the old peer path quietly swallows
  sends. On resume, treat the data path as suspect: route through the relay until the channel
  answers a round trip within a bounded deadline, and tear it down for re-establishment if it
  doesn't.
- **Prompts can be lost silently, and this is confirmed, not hypothetical.** The composer clears
  as soon as you submit (`Transcript.test.tsx:1071` asserts it). `relay-client.ts:757` reports
  success once the frame is emitted. If the outbound queue evicts it, the only trace is a log line
  (`relay-ws-socket.ts:881`). A write accepted by a socket that is already dead is lost the same
  way, with no overflow needed. Required fix: keep a sent prompt as **pending** in the transcript
  until the daemon's echo of that input arrives. If no echo arrives by a deadline or before a
  reconnect, show it as **not delivered**, with Retry and with its text restored to the composer.
  Never resend automatically: the prompt may have reached the daemon even though the echo was lost,
  and a duplicate prompt runs the agent twice.
- **On pause, do nothing clever.** No attempt to keep the socket alive or run a background task.
- **Say so in the product.** The docs ("On your phone") and `known-limitations.md` state that the
  app is connected only while it is open and sends no notifications.

### Phone-specific shell changes (shared by both targets unless noted)

- **Service worker and install hint off in the app.** `registerServiceWorker()` gates only on
  `isSecureContext`, and `https://localhost` on Android *is* a secure context — it would register a
  worker caching assets that are already local, beside Capacitor's own loader. Gate both
  `registerServiceWorker` and `InstallHint` on `platform.kind !== "capacitor"`.
- **Safe areas.** `mobile.css` uses bare `env(safe-area-inset-*)`. Android WebView below 140 reports
  wrong values (chromium 40699457); Capacitor injects corrected `--safe-area-inset-*`. Use
  `var(--safe-area-inset-X, env(safe-area-inset-X, 0px))`, harmless in the PWA where the variable
  is absent.
- **Keyboard.** `mobile.html`'s `interactive-widget=resizes-content` is honoured by Android Chrome
  and ignored by WKWebView. Configure `@capacitor/keyboard` (`resize: "native"`) so the composer
  stays above the keyboard on iOS; verify on device rather than assuming.
- **Status bar.** `@capacitor/status-bar` set to overlay with the theme's style, so the header's
  existing notch padding is what positions content on both platforms.
- **Android Back (app only).** Order: close an open Radix dialog or menu → close the drawer →
  `App.minimizeApp()`. Not `exitApp`: a user who backs out of a chat expects the app to resume where
  they were, which matters more under foreground-only.
- **External links.** Anything that opens a URL goes through `platform.openExternal`, not
  `window.open` or `<a target="_blank">` default navigation; the plan greps for both.

### Build

- `vite build --mode capacitor` → `dist/capacitor`, `CADRE_TARGET="capacitor"`, input
  **`mobile.html` only**, with `mobileEntryAsIndex` renaming it to `index.html` (`enforce: "post"`,
  failing the build if absent — the branch's review finding still applies).
- **Plugin frames.** The mobile entry deliberately leaves out the plugin host
  (`mobile/main.tsx:48-49`), so the capacitor build should not emit `/plugin-frames/*` or require
  the `plugins` submodule. That takes three changes, not one:
  - `pluginFrames` becomes a no-op in `capacitor` mode.
  - `PLUGINS_MODE` (`vite.config.ts:135`) is evaluated before the mode is known, and it throws
    when `CADRE_REQUIRE_PLUGINS=1`, which CI sets. It needs a scoped exemption for `capacitor`
    mode, and every other mode keeps today's check.
  - `shippedCsp()` (`plugin-frame-csp.mjs:58`) throws when the frame loader is not built. The
    phone needs a variant that returns `tauri.conf.json`'s base policy with no frame hashes.
    It must stay derived from that file rather than copied, so the two policies cannot drift.
- **CSP.** Inject that plugin-free policy via `cspMeta` in `capacitor` mode, as `web` mode does
  with its own. Capacitor's bridge is injected natively (WKUserScript on iOS, the JS interface on Android),
  which CSP does not govern, so the policy is expected to hold; it is the device checklist's job to
  prove it, because a wrong CSP blanks the app.
- **Native projects.** `npx cap add ios` / `android`, **committed** under `packages/client/ios` and
  `packages/client/android` (Capacitor's convention: they are source, edited by hand for the
  manifest and `Info.plist`). Not under `crates/` or `services/`, and outside the TypeScript lint.
- **Scripts:** `build:mobile`, `mobile` (dev server serving `mobile.html` at `/`), `cap:sync`.

### Versions (npm, 2026-10-26)

`@capacitor/core` 8.5.3, `@capacitor/cli` / `ios` / `android` 8.5.x, `@capacitor/app` 8.1.2,
`@capacitor/browser` 8.0.5, `@capacitor/keyboard` 8.0.6, `@capacitor/status-bar` 8.0.4,
`@aparajita/capacitor-secure-storage` 8.0.1. Pinned in `packages/client/package.json` only.

## Delivery, in order

Each step is its own PR and is useful on its own.

0. **This spec** (docs only).
1. **Server + protocol** — CORS origins (Caddy + nginx), nginx hides the upstream CORS headers
   and drops `Allow-Credentials`, an end-to-end CORS test through the proxy chain,
   `DeviceKind "mobile"` across Zod / generated Rust / both Go switches, with tests. Deploy the
   relay. Independent of any client code.
2. **Shared transport and shell fixes**, which also fix today's desktop and PWA:
   - `resume()` with per-state behaviour, called from `visibilitychange` in the PWA;
   - a `reconnected` event that re-attaches sessions from `resumeSeq`;
   - checking whether the data path is still alive after a resume;
   - pending / not-delivered prompts with a manual Retry;
   - a Sign out action in the drawer;
   - the safe-area fallback.
3. **Capacitor target** — `Platform.kind`, `capacitorPlatform`, the secure credential store (with
   the install marker, no fallback to `localStorage`, and sign-out that keeps keys and revokes
   the token), the mobile entry's target switch, gating the service worker and install hint, Back
   button, keyboard and status bar, the Vite mode with the plugin-free build and CSP,
   `enrolment.ts` kind and name. Unit tests with the native plugins mocked; the
   existing `mobile-shell` e2e must stay green in web mode.
4. **Native projects + device spike** — `cap add`, run the checklist below on one iPhone and one
   Android phone, record results as a `*-findings.md` spec. **Amend DESIGN.md §4.4 and §12** in
   this PR (mobile is Capacitor 8; the 2026-08-08 spec never amended it on `main`).
5. **Release plumbing** — signing, TestFlight / internal track, docs (`user-guide.md`,
   `known-limitations.md` loses "There is no phone or tablet app"). The native apps are built
   locally for releases; CI does not build them for now (owner, 2026-10-26).

### Device checklist (step 4)

On iOS and Android each:

1. `isSecureContext === true`; `RTCPeerConnection` exists; a WebRTC data channel opens to a
   machine, and `relayOnly` falls back to TURN.
2. Sign-in, register and recovery against the real relay — the CORS partial-failure shape
   (socket connects, `/auth/*` refused) must not appear.
3. The CSP meta tag is present and the app is not blank; the bridge works (version shows, Browser
   opens).
4. Credentials survive the app being killed. After uninstall and reinstall the app starts signed
   out (the install marker). Credentials are not in an unencrypted backup. Signing out keeps
   archives readable after signing back in. With secure storage forced to fail, nothing is
   written to `localStorage`.
5. Background for 2 minutes mid-stream, then resume: reconnected within ~3s, the events missed
   while away replayed from `fromSeq`, no duplicate rounds. Repeat across a Wi-Fi → cellular
   switch while backgrounded, and check that commands are not sent into a stale data channel.
   Send a prompt, then background the app at once: on resume it is either delivered or shown as
   not delivered, never silently lost.
6. A long session (~10k events) scrolls smoothly with the round history window — the real cost of
   a webview, and the one thing screenshots cannot answer.
7. Keyboard keeps the composer visible; safe areas correct in portrait and landscape; Back on
   Android behaves as specified.

## Out of scope for v1

Push and background delivery (needs relay-side persistence and replay; interacts with #169), a
phone acting as a machine, the workbench / editor / file browser, plugin frames on the phone,
project-first navigation, phone-approved desktop sign-in (the QR half of #140), and keychain
storage on desktop (#996).

## Owner answers (2026-10-26)

- **PWA device kind:** `"web"`. Step 1 changes `enrolment.ts` so the browser build sends it.
- **CI:** not now. No workflow builds the iOS or Android app; release builds are made locally.
  Revisit when the app goes to TestFlight / an internal track regularly.
- **App identity:** `dev.cadre.mobile` is a **temporary** id for development. It must be settled
  before the first App Store or Play Store upload, because it cannot change afterwards; step 5
  carries that decision.
