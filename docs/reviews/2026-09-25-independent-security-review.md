# Independent security review — auth, tokens, recovery, key grants, loopback (2026-09-25)

EPIC #757 §3E: *"An independent security review of auth, tokens, recovery, the key grants and the
loopback surface, before wave 1."*

> **Handling.** This record is internal. The two P0 findings (#867, #868) are live in published
> `v0.2.x` builds and are written here at fix-brief depth only, matching #746. **Before the
> repository visibility flip (#738), re-read this file**: once the fixed builds have shipped it can
> stay as it is; until then, move it out of the tree or cut the P0 sections to a one-line pointer.

## How this was done

- **Baseline:** `origin/main` @ `b3ff75d7` (PoCs ran on it or on `8f18728b`/`124d5544`, which have
  no changes in the files cited). All anchors below are against `b3ff75d7`.
- **Reviewers:** four fresh-context Claude sessions, one per area (relay auth; recovery; key
  grants and sharing; loopback and the daemon/webview boundary). None had watched the code being
  written, and each was told to read the source rather than the issues. The coordinating session
  then re-read the source behind every P0/P1 finding before filing it. Codex is not installed on
  this Mac, so this is the "fresh session of the same harness" route from `CLAUDE.md`.
- **Proof of concept:** throwaway tests in throwaway worktrees (Go route tests through the real
  `server.New` handler against a private Postgres; Rust tests through the real `SessionManager`
  and forwarder; a vitest against a stateful fake relay with the real crypto; and a release
  `cadre up` on non-default ports with an isolated state dir, probed from a script). Nothing was
  committed, no hosted service was touched, and no other session's daemon was touched.
- **Confirmed** means a PoC reproduced it, or (where marked) the whole chain was traced in code.
  **Suspected** means a plausible chain with at least one unexercised hop.

## Ranked findings

| # | sev | status | finding | issue |
|---|---|---|---|---|
| S1 | critical | confirmed (PoC ×2) | An observer (by default any plain workspace member) or a revoked sharee can make a shared machine start an agent: `session.spawn` has no role gate | #867 **P0** |
| S2 | high | confirmed (release daemon) | Loopback sockets receive every daemon broadcast (live transcripts) before presenting the token; the #746 fix blocks commands, not reads | #868 **P0** |
| S3 | high | confirmed (PoC) | A revoked device keeps rotating its refresh token and keeps its access token and socket | #869 P1 |
| S4 | high | confirmed (PoC) | Share / membership revocation does not reach live connections; no key rotation, WebRTC channel not closed | #870 P1 |
| S5 | high/med | confirmed (PoC) | Any user can register a machine's public key as a device and lock that machine out of `/auth/verify` | #871 P1 |
| S6 | high | confirmed (PoC) | Choosing Secure tier is silently reverted at the next password sign-in | #872 P1 |
| S7 | medium | confirmed (PoC) | ~100 addresses fill the global challenge pool; every device and machine sign-in then gets 503 | #873 P1 |
| S8 | medium | confirmed (release daemon) | The loopback pre-auth deadline can be outlived; the outbox is unbounded | #874 P1 |
| S9 | medium | confirmed (PoC) | Archive fork is authorized at workspace scope, bypassing the machine grid and explicit denies | #875 P1 |
| S10 | medium | confirmed (PoC) | A workspace admin can overwrite any user's key grant, even when denied on the machine; clients do not pin the machine key | #876 P1 |
| S11 | medium–high | confirmed by code trace | Discovered-session cwds become fs roots for every share role, so an observer can read under e.g. `~` | #877 P1 |
| S12 | medium | confirmed (a: PoC; b–e: reading) | DESIGN.md §10 understates the local surface: write-anywhere via `project.add /`, agent self-approval with forged attribution, account secrets reach the webview | #878 P1 |
| S13 | medium (deploy) | confirmed (Go side) | The tunnel deploy's `TRUST_PROXY=2` puts every client in one rate-limit bucket | #879 P2 |
| S14 | low–med | confirmed (PoC) | Unverified sign-ups squat an email forever; email uniqueness is case-sensitive | #880 P2 |
| S15 | high, latent | confirmed at library level; not reachable in shipped builds | The archiver seals session keys to whatever recovery key the relay names, ignoring the pinned root | #881 P2 |
| S16–18 | low | confirmed (reading / by design) | Hardening walk accepts an ancestor of home; backup prune can delete an older, different root; recovery-kit save follows links at 0644 | #882 P2 |
| S19–21 | low | S19 confirmed (reading); S20–21 suspected | Non-constant-time token compare; nothing authenticates the daemon to clients; `tauri.localhost` reachable from a Windows browser | #883 P2 |

### Suspected, not filed

| sev | finding | why not filed |
|---|---|---|
| low | `login` and `DELETE /auth/account` hold a writer DB connection while waiting on the argon2 semaphore (`accounts_writes.go` login; `account_delete.go:97`; pool 10 vs semaphore 8), so ~10 concurrent logins stall all writes | no timing PoC; needs ~1,000 source addresses because of the per-IP credential bucket |
| low | No per-account socket quota (`services/api/internal/relay/sockets.go:49-53`); one account with 20 /64s reaches the node cap | already accepted in the code comments; belongs with #747 |
| low | `GET /archives/{id}/contents` takes `grantMachineId` from the query with no role check on that machine (`archive_routes.go:896-905`); grants are never deleted on revocation | not PoC'd; archives are off for the alpha; overlaps #870 |
| info | `/auth/device/deny` is not in `CredentialPaths` | 40-bit codes; griefing only |
| info | Account enumeration via register 409 and login timing | deliberate and documented |

## Findings

### S1 — observer can start an agent on a shared machine (#867, P0, confirmed)

`crates/cadre-daemon/src/manager.rs:818` → `crates/cadre-daemon/src/ops.rs:268` (`spawn`): no call
to `machine_role_for` anywhere on the path, and the forwarder passes the command straight through
(`crates/cadre-forwarder/src/forwarder.rs:2482`). `ops.rs:444-463` then makes the spawner `Owner`
of the new session, which outranks their machine-level observer role. Every other dangerous
surface is gated (shells deny every relay principal, `crates/cadred/src/shell.rs:200-205`;
registry writes are owner-only, `crates/cadred/src/projects.rs:314`), so this is an omission
rather than a design choice. The default grid (`services/api/internal/rolelattice/lattice.go:129`,
`member: read`) makes every plain member of a workspace an observer of its machines. Present at
`v0.2.16`. Confirmed at the daemon level and end-to-end through the real forwarder with a
relay-stamped observer sender. **Fix brief:** gate `spawn` and `awaken` on
`{Owner, Collaborator}` for relay contexts and deny on no role; decide which launch-shaping
fields are owner-only. Patch release.

### S2 — unauthenticated loopback sockets receive broadcasts (#868, P0, confirmed)

`crates/cadre-transport/src/server.rs:403-405` subscribes the socket to `host.on_event`
immediately after the upgrade; the `authenticated` flag (`:546`) gates only inbound commands.
Confirmed on a release daemon: a socket with no `Origin` and no hello received a
`session.event`/`assistant_text` frame and a `project.lifecycle` frame, and reconnecting after each
deadline close captured every event. Present at `v0.2.16`, the #746 fix. DESIGN.md L395 ("this is
what excludes another local user") is therefore true for commands only. **Fix brief:** subscribe
after authentication; add a test that an unauthenticated socket receives nothing but the close;
patch release.

### S3 — device revocation is cosmetic (#869, P1, confirmed)

`accounts_writes.go:1356-1366` → `accounts.go:297` updates `Device.revokedAt` only; `refresh`
(`accounts_writes.go:758-821`) never checks the device and copies the binding to the successor.
PoC: three successful refreshes after revocation. There is no password-change route, so the owner
has no self-service kill switch; only an operator `suspend` or deleting the account ends it.

### S4 — revocation does not reach live connections (#870, P1, confirmed)

`services/api/internal/relay/visibility.go:126` re-syncs only `ws:`/`share:` rooms; `machine:` and
`session:` rooms are left only on `session.leave` or disconnect, and `onUserFrame`
(`server.go:1043-1048`) checks membership rather than current role. `revoke_sharee`
(`forwarder.rs:1808`) rotates no key and does not detach the WebRTC channel, and its doc comment at
`:1804` claims the opposite. PoC: after share deletion and a sweep, a sharee still received new
ciphertext and its frames reached the daemon stamped with its id.

### S5 — machine lock-out by key shadowing (#871, P1, confirmed)

`verify` (`services/api/internal/server/accounts.go:312-345`) looks a key up as a device before a
machine, and `registerDevice` (`accounts_writes.go:1288-1340`) checks only `Device`. Machine keys
reach every grantee as `senderPublicKey`. PoC: after an attacker registered the machine key as a
device, the machine's own signature authenticated as the attacker's user.

### S6 — Secure tier silently reverted (#872, P1, confirmed)

`packages/client/src/relay/enrolment.ts:455`/`:654-674`: `adoptNormalTier` re-creates the password
wrap whenever none exists, without consulting `status.secure` or any record of a choice; the test
at `enrolment.test.ts:235` asserts it. The user loses the property Secure tier exists for: a
dictionary attack on a stolen database, or a relay that sees the login password, opens the root
again.

### S7 — challenge pool exhaustion (#873, P1, confirmed)

`services/api/internal/challenge/challenge.go:71` (one global cap of 10,000, 60 s TTL) with
`/auth/challenge` only in the 100/min global bucket (`server.go:124-140`). PoC with default limits:
101 /64s filled the pool and a fresh client got 503. Machines re-authenticate every access-token
TTL, so the fleet goes offline.

### S8 — pre-auth deadline and unbounded outbox (#874, P1, confirmed)

`server.rs:558` (deadline arm cannot fire while parked in `write.send` at `:450`), `:392`
(unbounded outbox), `:68`/`:546` (unlimited `daemon.info` before auth). 40 non-reading
unauthenticated sockets all survived the deadline; daemon RSS went from 21 to 80 MB.

### S9 — fork bypasses the machine grid (#875, P1, confirmed)

`services/api/internal/relay/archive_routes.go:506,534` checks `CanWrite` at workspace scope; the
daemon's fork path (`crates/cadre-daemon/src/archive.rs:536`) has no requester and skips
`refused_cwd`. PoC: a workspace admin explicitly denied on the machine got 200 and `session.fork`
reached the machine. Archives are off for the alpha, which narrows but does not remove this.

### S10 — key-grant overwrite (#876, P1, confirmed)

`services/api/internal/relay/machines.go:711-770` checks the workspace role (`:757`) and lets a
manager write for any grantee (`:766`). No production client sets `pinnedMachinePublicKey`
(`packages/transport/src/relay-client.ts:115,700`; `crates/cadre-forwarder/src/relay_transport.rs:269`).
Demonstrated impact is denial of service and key substitution; no confidentiality loss was found.

### S11 — session cwds as fs roots for share roles (#877, P1, confirmed by code trace)

`crates/cadred/src/fs.rs:162-168` feeds every session summary's `cwd` (including sessions
discovered by mirroring) into one caller-independent root list, and any share role may read under
a root. That contradicts `crates/cadre-fs/src/authorizer.rs:317-320`. A discovered session's cwd
was confirmed to appear in `session.list`; the read through a live relay was not exercised.

### S12 — DESIGN.md §10 understates the local surface (#878, P1)

- (a) **Confirmed by PoC:** `project.add {"path":"/"}` from a local connection makes every later
  `fs.*` write outside the `~/.cadre` floor succeed, so the #611 compromised-webview case is
  *write anywhere* (and therefore code execution), not read-only. Relay callers cannot do this
  (`projects.rs:314`).
- (b) **By reading:** the agent (same OS user, #617) can read the token, connect, answer its own
  permission prompts, and name any `userId` in `client.hello` (`server.rs:530`, used by
  `crates/cadre-daemon/src/ops.rs:3028`). `crates/cadre-adapter/src/pty/approval_gate.rs:36-39`
  admits this; DESIGN.md L386/L388 read as if approval routing and audit attribution were controls
  against the agent.
- (c) DESIGN.md L393's list of what a local connection can do omits write-anywhere, the local
  shell, and answering prompts.
- (d) "The recovery key never enters the webview" is not a real guarantee: `cadre accounts list
  --json --all` (`packages/client/src-tauri/src/credentials.rs:84-99`,
  `crates/cadre-cli/src/verbs/accounts_verb.rs:54`) returns full `Account` records
  (`crates/cadred/src/paths.rs:1890`) including `usk` and `recoverySecretKey`.
- (e) DESIGN.md L395 is false for reads until S2 is fixed.

### S13–S21 (P2)

See #879–#883 for anchors and fix briefs. S15 deserves a note: nothing in production implements
`ArchiveEnvironment` (the only implementor is `crates/cadre-daemon/tests/common/archive.rs`), so
the archiver never runs in shipped builds. The defect is real in `cadre-archive` and must be a
precondition of #169, but it is not a live risk today. The recovery reviewer rated it high before
that was established.

## Answers to the review's explicit questions

- **Local file access (same user or a backup), after #762/#818:** nothing new gained, nothing
  material lost. `accounts/<id>.json` still holds the plaintext root, the `recoverySecretKey`, the
  device secret key and the refresh token (0600 in 0700). The prune removes extra copies but keeps
  the newest, and the export adds one more plaintext file wherever the user saves it.
- **A compromised relay and recovery:** the recovery-key import gives it nothing. The key is
  checked client-side against the relay's `recoveryPublicKey` (`enrolment.ts:534-538`); a
  substituted anchor makes a genuine key *fail*, and no service endpoint accepts a secret. The
  relay-side exposures are S6 (the password wrap comes back, and the relay sees the password at
  login), S10's missing pin, and latent S15.
- **Another local OS user:** since #762, file-level access is closed at every daemon start (0700
  dirs, stripped group/other bits, a protected DACL on Windows). Loopback commands are closed by
  #746. **Loopback reads are not** (S2), and the daemon is not authenticated to its clients (S20).
- **What a same-user local process can do now:** everything it could before #746, because it can
  read `daemon.lock`. That includes the agent approving its own tool calls under a forged name
  (S12b), which §10 should say.
- **Can a grantee escalate / read outside the grant / forge a sender?** Escalate: yes, observer →
  code execution (S1), and a denied admin → spawn via fork (S9). Read outside the grant: yes, under
  discovered-session cwds (S11) and after revocation (S4). **Forge a sender: no** (see below).
- **#611 / #617 documented vs code:** #617's "`~/.cadre` unreachable over `fs.*`" is accurate. The
  protected floor held even with `/` registered as a project. #611 is understated (S12a).

## Checked and found sound

- **Token verifier** (`services/api/internal/auth/verify.go`): EdDSA pinned, no `alg` dispatch;
  `crit` refused; `kid` required; exact-name claim decode; canonical base64; `iss`, `exp` and `sub`
  enforced; kind-keyed audiences mutually exclusive; `cnf.jkt` required on machine tokens and
  refused on user tokens; epoch floor inclusive and fail-closed.
- **Kind confusion:** machine tokens are refused by `RequireUser`; a machine token cannot mint a
  user token.
- **Machine proof-of-possession** (`internal/relay/pop.go`): per-connection nonce, a
  domain-separated transcript bound to `sub`, and a thumbprint compared against `cnf`.
- **Refresh rotation** is single-use under concurrency (`FOR UPDATE` plus a conditional update).
  Reuse is refused and logged, per the #95 owner decision.
- **Suspension and deletion:**
  - Suspension revokes refresh tokens, denies device requests, revokes auth keys and bumps every
    epoch; the mint gate is race-free.
  - Account deletion requires the password and sits in the credential bucket.
- **Device flow:** the device code is 256-bit and hashed; approve/deny and poll consumption are
  atomic and single-use.
- **Email verification tokens:** 256-bit, hashed, single-use and expiring.
- **Password hashing:** argon2id with m=19456, t=2, bounded parameters and a constant-time compare.
- **Admin surface:**
  - There are no admin HTTP routes, and `isAdmin` grants nothing on a route.
  - `cadre-api admin` needs database access.
  - A bootstrap admin has no password hash, so login answers 401.
- **Rate-limiter internals:** `TRUST_PROXY` defaults to trusting nothing, IPv6 is grouped per /64,
  and Redis is used with a per-process fallback. The base compose topology is correct; only the
  tunnel override is wrong (S13).
- **Sender identity:**
  - The relay overwrites `senderUserId` and strips `targetUserId` on user frames (`server.go:1054,1069`).
  - The daemon takes identity only from the stamp.
  - WebRTC channels are bound to the relay-stamped offerer, and the in-frame sender is ignored.
  - Targeted replies go to `user:<stamped id>`.
  - Presence `verified` rows come only from relay-authenticated joins.
- **Daemon write gates:** observer and revoked users are blocked on input, approvals, queue,
  interrupt, rebind, takeover, rename, pty and the rest. Shells need owner plus a local
  connection, and plugin and model writes need owner. Spawn (S1) and fork (S9) are the exceptions.
- **Role lattice** (`rolelattice`): ownership first, then the sharing switch, then the `denied`
  floor, then the union of share and grid. The machine layer is terminal. The #175/#176 "share as
  ceiling" premise is gone.
- **Loopback origin and token:**
  - The daemon binds 127.0.0.1 only.
  - The `Origin` check is exact, and refuses `null`, lookalike origins and duplicate headers.
  - The debug-only loopback-http allowance is off in the release sidecar.
  - The token has ~244 bits of OS entropy per boot, and `daemon.lock` is created `O_EXCL` 0600.
  - `cadre_loopback_token` hands it only to `ws://127.0.0.1:<lock port>`.
  - The token is not in `daemon.log`, and the diagnostics bundle (#855) masks its shape.
- **Tauri shell:**
  - There is one window with `core:default` only.
  - The CSP allows scripts from `'self'` plus `wasm-unsafe-eval`, with `frame-src 'none'`.
  - Plugin frames are `sandbox="allow-scripts"` without same-origin.
  - Markdown is rendered without `rehype-raw`, and the only `innerHTML` sink is regex-validated.
  - *Not verified:* whether an opaque-origin frame can reach Tauri IPC in a packaged WKWebView or
    WebView2.
- **Recovery-key export** (`crates/cadre-cli/src/verbs/recovery_key_verb.rs:295-354`):
  - The file is created `O_EXCL` at 0600.
  - Symlinks and existing paths are refused without `--force`; with `--force` the write is a temp
    file plus rename.
  - The key is checked against the account's public key and never printed.
  - The Tauri path uses the host's save dialog with no `fs:` or `dialog:` permission granted to
    the page.
- **Backup prune and hardening walk:** neither follows symlinks, the prune orders by name and keeps
  unreadable backups, and a failure is never fatal (see #882 for the residue).
- **Guardian recovery shares:** sealed to device keys; the relay cannot open them.

## Not fixed in this pass

Per the assignment, nothing was fixed. The findings go to the owner for triage first. S19
(constant-time compare) is the only trivial one, and it is low-value enough to ship alongside
#868/#874 rather than on its own.
