# Desktop credential store and sign-out — Design Spec

**Date:** 2026-08-19
**Status:** Design, implementing §F of issue #203 and moving the desktop's credentials onto
the §A store.
**Scope:** The desktop app stops persisting relay secrets in webview `localStorage` and reads
and writes `~/.cadre/accounts/` instead, through the existing `Platform` seam. Sign-out gains
the semantics #203 §F decided. The web target keeps `localStorage`, because a browser tab has
no filesystem.
**Components touched:** `desktop` (`packages/client/src/{platform,store,relay}`,
`packages/client/src-tauri`), `cadred` (`crates/cadred/src/paths.rs`), `cli`
(`crates/cadre-cli/src/verbs`).

---

## 1. The problem

Two independent credential stores exist for one product, and they do not agree.

**The desktop keeps everything in one plaintext `localStorage` blob.** `STORAGE_KEY =
"cadre.settings"` (`packages/client/src/store/store.ts:401`), read at `:455`, written at
`:627`. The credential-bearing member is `servers: JoinedServer[]`, and `JoinedServer`
(`packages/client/src/store/context.ts:120-143`) carries the device `secretKey`, the E2E
`usk`, `recoverySecretKey`, `recoveryPublicKey` and `refreshToken`. On Windows that lands in
`%LOCALAPPDATA%\dev.cadre.desktop\EBWebView\Default\Local Storage\leveldb\`.

There is no keychain and no store plugin anywhere in the tree: `packages/client/src-tauri`
depends only on `tauri`, `tauri-plugin-fs`, `serde`, `serde_json`, `tauri-plugin-opener`, and
neither `Cargo.lock` mentions `keyring` or `tauri-plugin-store`. The redesign spec already
recorded the gap — `docs/superpowers/specs/2026-08-16-relay-signin-redesign-design.md:373-377`.

**The machine keeps its own, elsewhere.** `~/.cadre/accounts/<accountId>.json`,
`active-account.json`, `user.json`, `bindings/<bindingId>.json` — `crates/cadred/src/paths.rs`.
The GUI never reads or writes any of them; `argv.rs` refuses the `login` verb through the
shell's CLI bridge precisely because it is a credential operation.

**So sign-out is wrong in both directions.** `removeServer`
(`packages/client/src/store/store.ts:963-969`) drops a `localStorage` row, revokes nothing
server-side, and leaves `~/.cadre` fully authenticated — binding included. And `cadre logout`
does not exist: `usage.rs:28` records it as *declined*, not merely unported, because it
"cannot be made correct for a machine holding a pre-multi-binding `relay.json`, where it would
silently remove nothing".

**One latent gap follows from that absence.** Nothing ever deletes `user.json`
(`paths.rs:1046` asserts it: *"user.json is copied, never moved"*), and `migrate_user_config`
re-migrates whenever `accounts/` is empty (`paths.rs:589`). No sign-out exists today, so
`accounts/` never empties and the resurrection cannot fire — but any sign-out that removes the
last account record would resurrect the signed-out identity on the next command.
`pair.rs:412` flags exactly this: *"when sign-out lands (#203 §F) it has to remove
`user.json`"*.

## 2. Decisions

| # | Decision |
|---|---|
| C1 | **The `Platform` interface is the split point.** `Platform` (`packages/client/src/platform/types.ts:4`) already exists to separate desktop from browser and already carries `localDaemon: LocalDaemon \| null` on the same principle. It gains `credentials: CredentialStore`. Two implementations, one interface, both tested. |
| C2 | **Only credentials move.** `servers` moves; `daemonUrl`, `userId`, `name`, `lastContextId`, `pinnedWorkspaces`, `themeId`, `themeMode`, `layoutMode`, `fonts`, `dockLayout`, `keybindings`, `activeProjectKey` stay in `localStorage` on both targets. They are not secrets, the CLI has no opinion about them, and moving them would put UI preferences into a file the CLI parses. |
| C3 | **`Account` grows the fields the GUI needs, all `#[serde(default)]`.** `deviceId`, `usk`, `recoveryPublicKey`, `recoverySecretKey`, `refreshToken`, `relayOnly`, `signedOut`. The struct's doc froze it at six fields "because any further field would be a guess about what the later slices of issue #203 need" (`paths.rs:404-406`); this is that slice. Defaults mean every file written by the current code keeps loading. |
| C4 | **Sign-out is a flag, not a deletion** (#203 §F decision 5). `signedOut: true` on the record; the keypair, the binding and all local state stay. A device key is a *decryption* key — #180 seals archive grants to it — so discarding the secret half silently forfeits that account's archives. |
| C5 | **C4 closes the `user.json` gap without deleting `user.json`.** A signed-out account keeps its file, so `read_accounts` stays non-empty, so `migrate_user_config`'s early return at `paths.rs:589` never re-fires. This is why sign-out is a flag rather than an unlink: deleting the record would both destroy the decryption key (C4) and re-open the resurrection path. `pair.rs:412`'s instruction to remove `user.json` is therefore **satisfied by making it unreachable**, not by unlinking a file that `paths.rs:1046` pins in place. |
| C6 | **A signed-out account is not offered as an identity and is not announced.** `read_accounts` keeps returning it — the file is the key's home — but `resolve_account` must not select it, and the GUI must not list it as a server. Retention is for decryption, not for authentication. |
| C7 | **Sign-out revokes the refresh token and nothing else.** `POST /auth/logout` revokes only the refresh token (`services/api/internal/server/accounts_writes.go:804-814`). Sessions keep running: the daemon owns them and clients attach, so surviving a detach is an existing invariant. |
| C8 | **The reason `logout` was declined does not apply to the verb §F describes, so it lands — and it reports what it kept.** `usage.rs:28` declined it because it "cannot be made correct for a machine holding a pre-multi-binding `relay.json`, where it would silently remove nothing": the TypeScript verb *removed bindings*, and with a legacy `relay.json` there were none to remove. §F decision 5 keeps the binding by design, so `logout` never touches `bindings/` or `relay.json` and the objection is answered by the redefinition rather than by a new refusal — refusing on a legacy file would block an operation that is now correct. What replaces the refusal is **saying so**: the verb prints what it did (token revoked, account no longer an identity) *and* what it deliberately left running (the machine binding, the keys, in-flight sessions), because a user typing `logout` may otherwise expect the machine to be disconnected. Its line returns to `USAGE`, so `every_verb_the_block_advertises_is_one_this_binary_accepts` covers it again. |
| C14 | **A missing refresh token is not a failure.** `cadre login` uses the device flow and never receives one, so a CLI-created account has nothing to revoke remotely; `POST /auth/logout` takes `{refreshToken}` and 400s on an invalid body (`accounts_writes.go:804-814`). The verb therefore skips the call and says it skipped it, rather than inventing a token or reporting a revocation that did not happen. |
| C15 | **A failed revocation still signs out locally, loudly.** The alternative — leaving the user signed in because the network blipped — is worse, and the token is cleared from disk regardless, so it cannot be spent from this machine afterwards. The warning names what did not happen. |
| C9 | **One core, two callers.** `paths::sign_out_account` backs both the CLI verb and the Tauri command, so the GUI and the CLI cannot drift on what sign-out means. |
| C10 | **Credentials load before the store exists.** `createSessionStore()` is synchronous (`store.ts:786`) and `main.tsx:31` calls it at module scope; reading `~/.cadre` needs an `await invoke(...)`. `createSessionStore` gains an optional pre-loaded credential argument and `main.tsx` awaits it first. Rejected alternative: start empty and hydrate — that renders a signed-out shell on every launch and races `bootConnect` (`main.tsx:363`), which reads `servers` to pick the context to restore. |
| C11 | **The Tauri commands are narrow and typed, not a filesystem grant.** Three commands — list, upsert, sign out — each taking and returning the account shape. `argv.rs`'s rejection of the `login` verb stays exactly as it is: these build their own argv in Rust rather than forwarding the webview's, so the property that the webview cannot ask the CLI to run an arbitrary credential verb is unchanged. Each validates that a webview-supplied `relayUrl`/`userId` is non-empty and does not begin with `-`, so a value like `--machine-only` cannot arrive as a flag. |
| C16 | **The shell drives the bundled `cadre` sidecar; it does not reimplement the store, and it does not link it.** Three routes were possible and two are wrong. Depending on `cadred` would pull 11 sibling crates — the daemon, transport, adapter, forwarder — into a shell whose entire dependency list is five, across a workspace boundary. Reimplementing `accounts/` in `src-tauri` would put the file format in two languages' worth of code and, worse, let sign-out *semantics* diverge — the exact bug class this PR exists to remove, and one no field-list drift test would catch. So the shell spawns the sidecar it already bundles and already runs (`exec.rs`, `cadre_exec`), which makes `paths::sign_out_account` the single core in fact rather than by aspiration (C9). Cost: one process spawn at boot, one per sign-in, one per sign-out. |
| C17 | **Secrets travel on stdin, never on argv.** `cadre accounts upsert` reads its JSON from stdin, because a command line is visible to every process on the machine via `ps`/`Get-CimInstance`. `run_engine` currently hard-codes `Stdio::null()`; it gains an optional stdin payload. Reads (`accounts list --json`) and sign-out (`logout --user`) carry no secret and stay on argv. |
| C18 | **`cadre logout` gains `--user <userId>`.** The GUI signs out one named account, and a relay override alone refuses when a machine holds two accounts on that relay — `AmbiguousRelay`'s own message says to "pick one by its id once `--account` lands". This is that discriminator, and it serves the CLI equally. A `userId` is not a secret, so argv is fine for it. |
| C12 | **Migration is one-way, once, on the desktop only.** If `cadre.settings` holds `servers` and `~/.cadre` has no record for a given `(relayUrl, userId)`, write it, then rewrite `cadre.settings` without the secret fields. |
| C13 | **`(relayUrl, userId)` crosses the bridge, never an id.** The two sides key the same account differently — TS `serverId` is `${relayUrl}#${userId}` (`context.ts:167-169`), Rust `accountId` is `sha256("{relayUrl}\|{userId}")[..12]` (`paths.rs:439-447`) — so the commands take the pair and let `account_id_for` derive the id on the Rust side. The alternative, reimplementing that sha256 in TypeScript, would put the file-naming rule in two languages, and A2 in the §A spec is explicit that the derivation must not diverge. `load()` mints `serverId` from the pair it gets back. |

## 3. Shape

```ts
// packages/client/src/platform/types.ts
export interface CredentialStore {
  /** Every account this target knows, signed-out ones excluded (C6). */
  load(): Promise<JoinedServer[]>;
  /** Create or update one account, keyed by (relayUrl, userId). */
  upsert(server: JoinedServer): Promise<void>;
  /** Mark signed out. Keeps the keypair (C4). Identified by the pair, not an id (C13). */
  signOut(relayUrl: string, userId: string): Promise<void>;
}
```

```rust
// crates/cadred/src/paths.rs — added fields only; the first six are unchanged and in order.
pub struct Account {
    pub account_id: String,
    pub relay_url: String,
    pub user_id: String,
    pub public_key: String,
    pub secret_key: String,
    pub display_name: String,
    #[serde(default)] pub device_id: Option<String>,
    #[serde(default)] pub usk: Option<String>,
    #[serde(default)] pub recovery_public_key: Option<String>,
    #[serde(default)] pub recovery_secret_key: Option<String>,
    #[serde(default)] pub refresh_token: Option<String>,
    #[serde(default)] pub relay_only: bool,
    /// Signed out per #203 §F: not an identity any more, but the key stays for decryption.
    #[serde(default)] pub signed_out: bool,
}
```

## 4. What this does not do, stated rather than implied

- **No at-rest protection on Windows.** `write_private_json` applies `0o600` under
  `#[cfg(unix)]` only (`paths.rs:303-315`), as does `ensure_state_dir` (`paths.rs:48-56`). So
  `~/.cadre/accounts/*.json` on Windows is a plain user-readable file — the same exposure as
  the leveldb it replaces. The wins here are a single store and an enforceable sign-out, not
  encryption. Changing that needs DPAPI or a keychain and is explicitly out of scope.
- **The key still reaches the renderer.** `packages/client/src/crypto/archive-reader.ts`
  decrypts archives in the page with the viewer's own key, so the secret transits into the
  webview at runtime whatever its durable home. This shrinks the at-rest footprint; it cannot
  remove the key from page memory.
- **Web is unchanged, and remains the weaker target.** `localStorage` is XSS-reachable. The
  real web fix is to stop persisting a permanent `secretKey` in the tab and spend the
  `refreshToken` instead — which today is stored and never used, since no `/auth/refresh`
  caller exists in `packages/client`. Its own change.
- **Migration does not scrub superseded LevelDB pages.** Rewriting `cadre.settings` without
  the secret fields leaves prior values recoverable in `*.ldb` until compaction. Stated in
  the PR rather than claimed away.
- **No device revocation.** #203 decision 6: re-login reuses the stored key and never
  auto-revokes, because `ErrPublicKeyInUse` holds even for revoked rows
  (`services/api/internal/accounts/accounts.go:238-241`) and revocation invalidates every
  grant sealed to that key.

## 4a. Amended by review

An independent review pass found five defects in the first implementation. The decisions they
changed are recorded here rather than left implicit in the diff.

| # | Decision |
|---|---|
| C19 | **`load()` returns signed-out records too, flagged.** C6 said the store excludes them; that made migration unable to distinguish "never held" from "signed out", so it re-wrote the stale `localStorage` row over a signed-out record — resurrecting the account *and* replacing its `usk` with the row's absent one. The Tauri command asks for `--all`; callers that want identities filter. C6 still holds for what reaches the rail. |
| C20 | **`accounts upsert` merges; an absent field means unchanged, never cleared.** A caller that knows less than the record must not be able to erase what it does not know — a client predating E2E enrolment carries no `usk`, and a wholesale replace nulled the stored one. |
| C21 | **`cadre logout` refuses a relay override naming no signed-in account, and revokes at the account's own relay.** `resolve_account`'s A9 rule (an unmatched override stays a bare URL override) is right for verbs that *talk to* a relay and wrong where the relay *names the account*: with a.test signed out and b.test live, `logout https://a.test` resolved to b.test, posted B's refresh token to relay A, and signed B out. |
| C22 | **The store is handed the credential store only on a successful read.** C10 gated write-through on `credentials.external`, which is "is there a bridge" — true in a packaged window whose bundled binary is missing. Sign-out then deleted the `localStorage` row, the only copy, before failing to reach the machine. |
| C23 | **Write-through is chained, and the migration redacts immediately.** Independently fired writes can land reversed, leaving the machine signed in to an account the client dropped. And `adoptCredentials` only set a flag, so `servers: []` reached `localStorage` on the next incidental save — a launch that migrated and closed left the whole blob behind. |

Two findings were **rejected as pre-existing rather than introduced here**: account writes are not
atomic (`write_private_json` truncates in place, and has for every binding and account file since
the store existed), and `cadre login`'s read-modify-write can lose a concurrent update. Both are
real; neither is this change's to fix, and C20's merge narrows the damage of the second.

## 5. Tests

Each written to fail before the change, per the repo's rule and the
`verify-tests-fail-without-fix` memory.

**Rust (`crates/cadred/src/paths.rs`)**
- A six-field `accounts/*.json` written by the current code still deserialises (C3).
- `sign_out_account` sets `signed_out` and leaves `secret_key`, `public_key` and `usk` intact (C4).
- `migrate_user_config` returns `None` when the only account is signed out — the resurrection
  path stays closed (C5).
- `resolve_account` does not select a signed-out account (C6).

**Rust (`crates/cadre-cli`)**
- `logout` reports the binding and the keys as kept, so the user is not left believing the
  machine was disconnected (C8).
- `logout` with no stored refresh token skips the relay call and says so, rather than
  reporting a revocation that did not happen (C14).
- A failed revocation still signs out locally and warns (C15).
- `logout` on a machine with no account refuses rather than reporting success.
- `USAGE` advertises `logout` and the existing every-verb test passes.

**TypeScript (`packages/client`)**
- `webPlatform.credentials` round-trips through `localStorage`.
- `tauriPlatform.credentials` calls the three commands with the expected payloads.
- `load()` omits signed-out accounts (C6).
- Migration writes each `(relayUrl, userId)` once and strips the secret fields from
  `cadre.settings`, leaving the non-secret keys untouched (C2, C12).
- Sign-out issues `POST /auth/logout` and keeps the stored keypair (C4, C7).
- `bootConnect` still restores `lastContextId` when credentials arrive from the async load (C10).
