# Mobile client: Capacitor 8 over the existing web build

**Date:** 2026-08-08
**Status:** initial version implemented (workspaces / projects / sessions / chat)

## Decision

Ship the iOS and Android client as **Capacitor 8** wrapping the existing `@cadre/client` web
build. Keep **Tauri 2** for desktop. One React codebase, two thin native shells, three build
targets (`tauri`, `web`, `capacitor`).

This **amends DESIGN.md §4.4 and §12**, which named Tauri 2's own mobile targets as the mobile
path. That was recorded as part of a *desktop* framework decision, and its stated payoff — "one
shell everywhere" — does not survive contact with the actual requirement.

## Why not the alternatives

**Tauri 2 mobile** is the incumbent choice and the most architecturally symmetric: the phone would
run literally the same app as the desktop. Rejected on two measured grounds.

- *Push notifications have no credible path.* The official plugin PR (tauri#11652) has been a draft
  since 2024-11 with no movement since 2025-03. The best community option
  (`Choochmeque/tauri-plugin-notifications`) has 77 stars, one maintainer and ~18.6k total crate
  downloads; the alternatives have 3–9 stars, no releases, or are archived. Push is "nice-to-have,
  later" for v1, but with Capacitor "later" is `pnpm add @capacitor/push-notifications`, whereas
  with Tauri it is a Swift + Kotlin plugin we write and then own indefinitely.
- *The dev loop is the slowest of the three*, with the Rust rebuild inside it (reported 5–6 min
  recompiles; Vite asset loads stalling over `tauri.localhost`).

The symmetry it buys is worth little here, because the phone screens are separate from the desktop
screens regardless — see "What is actually reused".

**React Native / Expo** is real prior art: `slopus/happy` ships this exact product shape, and
notably renders sessions as structured per-tool views with **no terminal emulator**, which is also
how CADRE's `TranscriptView` already works. Rejected because it is the only option that discards
`src/components/ui/` (Radix is DOM-only), the theme system and Tailwind — and because Happy itself
wraps `react-native-web` in Tauri for desktop, i.e. converged on a webview from the other direction.

**One myth cleared up:** the widely-repeated claim that `http://tauri.localhost` is not a secure
context on Android (which would disable `RTCPeerConnection`) is **false**. Chromium's
`is_potentially_trustworthy.cc` calls `IsLocalhost` before any scheme check and `.localhost`
qualifies; WebKit treats both `capacitor://` and `tauri://` as trustworthy. WebRTC data channels are
therefore not a differentiator between any of the three options. This is derived from engine source,
not measured on a device — see "Open items".

## What is actually reused

The reuse is **below the view layer**, which is what the requirement asked for ("shared logic,
separate mobile screens").

| Reused unchanged | Re-authored for the phone |
| --- | --- |
| `@cadre/protocol` (zod only, zero Node imports) | phone navigation stack (`src/mobile/nav.ts`) |
| `@cadre/crypto` (browser-safe) | four screens (`src/mobile/screens/`) |
| `@cadre/transport/client` — relay socket.io, `WebRTCDataPath`, `MultiMachineTransport` | phone chrome (`src/mobile/chrome.tsx`) |
| `src/store/` — zustand store + framework-free `controller.ts` | the composer (16px, explicit Send) |
| `src/relay/`, `src/crypto/`, device flow, Ed25519 challenge/response | — |
| `TranscriptView`, `PermissionPrompt`, `LoginPanel` | — |
| the theme system, Tailwind tokens, `lucide-react` | — |

Not shipped to the phone at all: the dockview workbench, the Monaco editor stack, `src/fs/local.ts`.
The mobile bundle is **437 kB JS (135 kB gzip)**; the desktop bundle's Monaco chunks alone are
5.6 MB.

## Architecture

### The `Platform` seam

`src/platform/types.ts` already defined the interface and `platform.web.ts` already implemented it
fully. Mobile is a third implementation, selected by the same build-time define:

```
CADRE_TARGET = "tauri" | "web" | "capacitor"   // vite.config.ts `define`
```

`platform.capacitor.ts` differs from `webPlatform` in exactly two places, both justified:

- `openExternal` routes through `@capacitor/browser` rather than `window.open`, which inside a
  Capacitor webview either does nothing or replaces the app's own document — stranding the user
  mid-device-flow-login.
- `getAppVersion` reports the real bundle version via `@capacitor/app`.

Both use dynamic `import()` with a fallback, so the module stays importable from Node (unit tests)
and from a plain browser (the scenarios harness) where no native bridge exists.

### Build target

- Entry: `mobile.html` → `src/mobile/main.tsx`. Separate from `index.html` so the desktop entry's
  workbench and Monaco imports are never reachable from the mobile graph.
- `vite build --mode capacitor` → `dist/capacitor`, which is Capacitor's `webDir`.
- A `mobileEntryAsIndex` plugin renames the emitted `mobile.html` to `index.html`, because a
  Capacitor webview loads `index.html` from the root of `webDir`. It must be `enforce: "post"`:
  Vite's own `vite:build-html` adds the HTML during *its* `generateBundle`, so a normal-order
  plugin finds nothing to rename. (Caught in review — the first build shipped `mobile.html` and
  would have loaded a blank page.)

### Navigation

A stack, not a dock: `workspaces → projects → sessions → chat`. Each `Route` carries every id its
screen needs, so a screen is renderable from its route alone — which is what keeps the back button
honest when the store changes underneath it. The Android hardware back button is bound through
`@capacitor/app`; pressing back at the root exits the app.

The stack resets on `activeContextId` change: every id on it belongs to the context it was pushed
in, so a relay switch would otherwise render another account's workspace, or silently match a
different one.

`replace` exists for one case: `controller.takeover` sets `selectOnNextCreate`, so the writable fork
lands in `activeSessionId`. The dock reacts to that field and the phone stack does not, so
`MobileApp` watches it and swaps the top of the stack. Replace and not push — Back must not return
to the mirror that just ended. (Caught by Codex review.)

### Login

The phone passes `LoginPanel` two props the desktop shell does not, and both are load-bearing:

- `openBrowser={platform.openExternal}` — the panel's default is `window.open`, which inside a
  Capacitor webview either does nothing or replaces the app's own document, stranding the device
  flow. Omitting this made `capacitorPlatform.openExternal` dead code.
- `onLogin` — the default handler persists the account and re-points the active scope but never
  dials. On desktop a local daemon is already connected and `LoginDialog` calls `switchContext`
  explicitly; on a fresh phone install `bootConnect` has already finished with no account, so
  without this the app sits on "Connecting…" until restarted.

(Both caught by Codex review.)

### Session → project mapping

An org project is a name in the workspace tree with a list of *checkouts* (machine + path). A
session belongs to a project when a checkout matches on `machineId` **and** either:

1. `session.projectId === checkout.daemonProjectId` (app-spawned, exact), or
2. `isPathInside(session.cwd, checkout.path)` (mirrored sessions carry no `projectId` at all, and
   on a working machine they are the majority).

`machineId` is checked first because two machines routinely hold the same repo at the same absolute
path. `isPathInside` is exported from `machine-overview.ts` rather than reimplemented, so the two
surfaces cannot drift on the boundary rule (`/work/site-fix` is not inside `/work/site`).

Resolution is **global across the workspace's projects**, which is why `assignSessionsToProjects`
returns a `Map` rather than answering one project at a time. Checkouts nest — `/repo` in one
project, `/repo/sub` in another — and deciding each project independently put such a session in
*both* lists and let a loose path match outrank an exact `daemonProjectId` match elsewhere. Exact
wins outright; among path matches the longest checkout root wins. That is the precedence
`projectIdForCwd` already applies on the desktop, so the surfaces agree. (Caught by Codex review.)

### Shared-code changes

Three small edits to existing files, each to avoid duplicating logic:

- `machine-overview.ts` exports `normalizePath` / `isPathInside`; `projectIdForCwd` now uses the
  latter.
- `approvals.ts` (new) holds `selectPendingApproval`, extracted verbatim from `SessionPanel` and now
  used by both surfaces. The "prefer the latest *unresolved* request, fall back to the most recent"
  rule is too subtle to implement twice.
- `TranscriptView` takes an optional `scrollRef`, so the phone can keep the newest line in view
  while streaming. The desktop passes nothing and is unaffected.

And one protocol change: `DeviceKind` gains `"mobile"`, so a phone does not register itself as a
desktop in the user's device list. The value is carried in **three** hand-written places that must
move together — the zod enum in `@cadre/protocol`, the relay's own `DeviceKind` union in
`relay/src/store.ts`, and the `toDeviceKind` validator in `store-prisma.ts`, which throws
`unknown device kind` on anything it does not recognise. Widening only the protocol typechecks the
client fine and breaks the relay at runtime; that is exactly what the first attempt did. (Caught by
Codex review.) No migration: Prisma stores `kind` as a plain string.

## Testing

- **Unit:** `sessions.test.ts` (16 cases: daemon-id match, cwd match, sibling-prefix rejection,
  cross-machine isolation, separator/case normalization, dedup, ordering, immutability),
  `nav.test.ts`, `approvals.test.ts`. Suite: 419 passing.
- **Visual + e2e:** six scenarios (`mobile-workspaces`, `mobile-projects`, `mobile-sessions`,
  `mobile-chat`, `mobile-chat-approval`, `mobile-empty`) in the existing harness, so the phone
  screens get the same screenshot and Playwright coverage as everything else. `renderMobile` clamps
  to a 390px-wide column at full viewport height — pinning 844px overflowed an 800px viewport and
  silently clipped each screen's header out of every shot.
- **Builds:** `build:mobile` and the desktop `build` both verified; the desktop bundle still emits
  `index.html` + `scenarios.html` and nothing else.

## Open items

These are known gaps, deliberately not guessed at:

0. **BLOCKING — the relay sends no CORS headers.** `packages/relay/src/app.ts` registers
   `@fastify/rate-limit` and `@fastify/static` and nothing else; there is no `@fastify/cors`, and
   `new Server(app.server, { transports: ["websocket", "polling"] })` in `server.ts:99` sets no
   `cors` option either. On a device the bundle runs from `capacitor://localhost` (iOS) or
   `https://localhost` (Android), so every `fetch` in `src/relay/registry.ts` (`/auth/challenge`,
   `/auth/verify`, `/machines`) and the whole device flow is cross-origin and will be refused. The
   WebSocket transport itself is exempt from CORS, so the socket may connect while *auth* cannot —
   a confusing partial failure.

   This is **not introduced by this change**: the Tauri desktop client makes the same cross-origin
   `fetch` calls from `tauri://localhost`, and the package depends on `@tauri-apps/plugin-fs` but
   not `plugin-http`, so it has no native bypass. The likely reason it has gone unnoticed is that
   the web build is served *by* the relay and is therefore same-origin. Fixing it is relay-side
   work with an allowed-origins decision attached, so it is recorded here rather than bolted onto a
   client commit — but the mobile app cannot log in until it is done.

0b. **BLOCKING BEFORE RELEASE — identity keys sit in `localStorage` on the phone.**
   `createSessionStore` persists `relayAccounts` to `localStorage` under `cadre.settings`
   (`store.ts:197`), and each entry carries `secretKey`, `usk`, `recoverySecretKey` and
   `refreshToken` in plaintext. That is a defensible trade in a browser tab; on a phone it is a
   downgrade, because the platform offers Keychain and Keystore and the webview's data store is
   reachable through a device backup or a jailbroken/rooted filesystem. The exposure is the signing
   identity *and* the session-decryption material — everything needed to impersonate the user and
   read archived transcripts.

   Not fixed here because it is not a small change: the store's persistence is synchronous
   `localStorage` and every secure-storage API is async, so it needs a real seam (secrets through
   `@capacitor/preferences` backed by Keychain/Keystore, or a dedicated secure-storage plugin, with
   non-secret preferences left where they are). Doing it badly — a half-migrated store that writes
   to both — would be worse than the current state. It must land before anything ships to a store.
   (Raised by Codex review.)

1. **No CSP on the mobile bundle.** `build:web` injects the Tauri policy as a meta tag; the mobile
   entry does not. That policy has never been exercised against a `capacitor://` origin or against
   the way Capacitor injects its native bridge, and an untested policy fails by blanking the app —
   the exact failure `cspMeta` already documents. This is a real gap versus desktop and web, and it
   needs a device to close.
2. **The device spike.** Nothing here has run on a phone. Confirm on both platforms:
   `isSecureContext === true`, a WebRTC data channel opens to the relay, and streaming ~10k
   transcript events into `TranscriptView` stays smooth while scrolling. The scroll question is the
   real cost of choosing a webview and is the one thing screenshots cannot answer.
3. **No `ios/` or `android/` native projects yet.** `cap add ios` / `cap add android` need Xcode and
   Android Studio; `cap:sync` is wired and ready.
4. **Push notifications** deferred by decision, on the strength that Capacitor makes them cheap
   later. Note `@capacitor/push-notifications` explicitly does not support iOS *silent* push —
   that stays native work whichever framework we pick.
5. **iOS background execution** is an OS constraint no framework changes: sockets die shortly after
   backgrounding. The relay must persist/replay stream state and push must carry enough to be useful
   without a live socket. Design for this before relying on background delivery.
6. **`permission_request` renders as a bare kind string** in `TranscriptView` (there is no `case`
   for it in `lineFor`), visible in the `mobile-chat-approval` screenshot. Pre-existing desktop
   behaviour, not introduced here; left alone rather than changing a shared component out of scope.
