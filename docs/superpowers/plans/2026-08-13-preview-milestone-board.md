# Preview milestone — proposed board contents

**Date:** 2026-08-13
**Status:** draft for review, component by component
**Board:** [CADRE Development](https://github.com/orgs/AlayaCapybara/projects/1)
**Milestone:** `Preview` (one milestone only — everything else carries no milestone)

## The scope gate

**Preview means: a colleague at the company can install CADRE, connect it to our
relay, and use it for real work — and when it breaks we can tell why.**

Three tests. An item is in `Preview` only if failing it would stop that sentence
from being true:

1. **Can they get it?** An installable client and a relay that boots.
2. **Can they use it?** Onboarding without an admin running `curl` by hand.
3. **Can we support it?** Logs and health signal when a teammate says "it broke".

Explicitly **not** Preview, despite being real work: SaaS multi-tenancy, OIDC,
public distribution, code signing/notarization for external users, the Rust
daemon port, audit log, marketplace concerns. Internal users tolerate rough
edges; they do not tolerate "it doesn't install" or "nobody knows why it failed".

## What the survey found

Three sweeps (code debt, deferred specs, ops/onboarding readiness) agree on one
shape: **the engineering is mature, the delivery layer is nearly absent.**

- Conventional code debt is close to zero: **0** TODO/FIXME/HACK across all 8
  packages, **0** `@ts-ignore`, **0** commented-out tests. All 55 empty catches
  carry a documented rationale; all 7 skipped tests are environment-gated.
  `protocol`, `crypto`, and `transport` are effectively debt-free.
- The gaps are concentrated in **infra**, **desktop packaging**, and **docs** —
  the three things a new teammate touches first and a solo author never needs.

That is why this milestone is weighted toward `infra` and `desktop` rather than
spread evenly across components. Two P0s were verified by hand against source,
not taken from the survey (see below); both are real.

---

# Preview milestone

20 items, filed as issues #1-#20. Ordered by component, P0 first within each.

## Decisions taken at review (2026-08-13)

| Question | Answer |
| --- | --- |
| TLS for an internal preview | **In scope.** `cadre login` posts a password; cleartext is not acceptable even internally |
| Signed installers | **Deferred.** Teammates click through Gatekeeper/SmartScreen; costs a support conversation each |
| Plaintext secret keys in `~/.cadre/user.json` | **Deferred to a keyring later.** Explicitly accepted, not overlooked |
| Milestone name | `Preview` |

## infra — 6 items (the largest gap)

### P0 · S · Fix the production relay image, which crashes on boot
**Verified by hand.** `@cadre/relay-web` is not a dependency of `cadre-relay`
(`packages/relay/package.json`, build script is bare `tsc -p tsconfig.json`), so
`deploy/relay.Dockerfile`'s `--filter cadre-relay...` never builds it and
`packages/relay/dist/web` never exists. `WEB_ROOT` is unset in
`deploy/docker-compose.yml`, so `packages/relay/src/server.ts:29` defaults to
that missing path. `packages/relay/src/app.ts:1506` guards with
`if (deps.webRoot)` — always truthy, since the default is a string — so
`fastifyStatic` always registers against a root that isn't there. The project's
own `deploy/relay.dev.Dockerfile:38` comment states *"@fastify/static throws
when its root does not exist"* and works around it with an empty dir; prod has
no such workaround.

Implication worth stating plainly: **the prod compose file has almost certainly
never been run.**

> **Correction (2026-08-13, after PR #23).** The "crashes on boot" claim above is
> **wrong**. `@fastify/static` 8.3.0 `checkPath()` (`index.js:486`) logs a warning
> and *returns* on `ENOENT`; only a **relative** root (`:478`) or a root that is a
> **file** (`:495`) throws. The relay booted and silently 404'd `/`, `/login` and
> `/device`, with the warning swallowed by `Fastify({ logger: false })` — issue #15.
>
> The error came from trusting the comment at `deploy/relay.dev.Dockerfile:38` as
> evidence. A code comment is a claim, not a measurement. The shipped fix is broader
> than the issue asked, closing the genuine relative-path crash vector.
>
> The "never been run" conclusion still stands, on better evidence: the web bundle
> was never built into the image, and the pinned MinIO tag looks like a placeholder
> that blocks relay startup through `depends_on` (issue #25 — unconfirmed, the
> registry is unreachable from this machine).

*Acceptance:* `docker compose -f deploy/docker-compose.yml up` reaches a
healthy relay from a clean volume, and either serves the web UI or is explicitly
configured not to. Existence-check `webRoot` rather than relying on the default.

### P0 · M · Stand up CI: build, typecheck, test on every PR
There is **no CI of any kind** — zero workflow files, zero `ci`-typed commits,
zero tags. `CONTRIBUTING.md` currently codifies a manual substitute ("pasted
command output, not a claim"), which does not survive a second committer.

*Acceptance:* a PR with a failing test cannot be merged green. Runs `pnpm
build`, `pnpm typecheck`, `pnpm test`, plus `cargo test` for the Tauri shell.

### P1 · S · Add `/health` and wire compose healthchecks
No health route exists anywhere in `packages/relay/src/app.ts`. `depends_on` is
unconditional, so relay races postgres on boot and relies on `restart:
unless-stopped` to converge.

*Acceptance:* `/health` reports process + DB + Redis reachability;
`depends_on: condition: service_healthy` replaces the bare form.

### P1 · S · Pass the missing env vars through compose and document all of them
`deploy/.env.example` documents 10 of the 27 vars `server.ts` reads. Eight are
never passed by compose, and two of those break onboarding silently:
`WEB_BASE_URL` defaults to `localhost:8787`, so every verification link and
device-flow URL points at the user's own machine; `EMAIL_TRANSPORT` defaults to
`console`, so verification emails are printed to container logs and never sent.

*Acceptance:* all 27 documented in `.env.example`; a teammate can complete email
verification against a deployed relay.

### P1 · M · TLS termination for the relay
`deploy/docker-compose.yml` publishes `8787:8787` in plaintext with no reverse
proxy or cert automation. `cadre login` posts a password over that URL. Internal
network is not an argument for cleartext credentials.

*Acceptance:* relay reachable over HTTPS with automated certs; the plaintext
port is not published.

### P1 · M · Document a Postgres and MinIO backup/restore procedure
`pgdata` and `miniodata` are bare named volumes — no dump job, no retention, no
tested restore. The archive feature makes this sharper: it is the durability
story, and it currently has none underneath it.

*Acceptance:* a documented restore exercised once from a real dump.

## desktop — 5 items

### P0 · XS · Add `bundle.resources` so the packaged app can find its engine
**Verified by hand.** `packages/client/src-tauri/tauri.conf.json` has a `bundle`
block with only `active`, `targets`, `icon` — **no `resources` key**. But
`src-tauri/src/paths.rs:52` documents `BUNDLED_ENGINE_ENTRY = "engine/cadre.js"`
with the comment *"`bundle.resources` maps `../../cli/dist-engine` → `engine`"*,
and `resolve_engine_entry` in non-dev mode checks **only**
`resource_dir/engine/cadre.js`. A real installer therefore ships an app that
cannot locate its engine and does nothing.

One config key. It is XS to fix and it blocks every other packaging item, so it
goes first.

### P0 · M · Build, measure, and smoke-test a packaged installer
The runtime/distribution spec calls this *"never done — the missing number under
every distribution decision"*. The workbench spec separately demands a packaged
smoke test covering CSP, codicons, fonts, and workers, because those break only
when packaged.

*Acceptance:* an installer exists for at least one OS, its size is recorded, and
a smoke test launches it and opens a session.

### P0 · M · Bundle a Node runtime, or fail loudly when it is absent
`src-tauri/src/main.rs:23` falls back to bare `"node"` on PATH. No runtime is
bundled, so a non-developer teammate installing the app gets a **silent**
failure. Bundling is the right answer; a clear error is the acceptable floor.

### P1 · S · Stop `Connect` tearing down the relay pool
`ConnectionBar.tsx:41` always calls `controller.connect()` regardless of active
context, so pressing Connect in a relay workspace destroys the relay pool. The
local-mode spec §7.2 calls this the top follow-up and notes the fix is one line
(`controller.switchContext(active)`) — but it changes relay-mode behaviour, so
it needs a test, not just the line.

### P1 · XS · Set a real version instead of `0.0.0`
`tauri.conf.json`, `Cargo.toml`, and every `package.json` are `0.0.0`. A preview
you cannot name is a preview you cannot collect bug reports against.

## docs — 3 items

### P0 · M · Write a user-facing install and pairing guide
`README.md` addresses someone *building the repo*; it ends at `pnpm install`.
There is no install path that isn't clone-and-build, and the only pairing
instructions live in `deploy/README.md` — which a new teammate has no reason to
open.

*Acceptance:* `docs/install.md` takes a teammate from nothing to an attached
session without reading `deploy/`.

### P1 · S · Refresh the stale README
README says the CLI is `up`/`spawn` with *"`attach`/`ps` planned"*. Both
shipped, along with `run`, `bindings`, `logout`, `daemon enable/disable`, and
three `login` forms. The README under-sells and mis-describes the real surface.

### P1 · M · Write a troubleshooting guide
No page covers the predictable failures: daemon won't start, relay unreachable,
WebRTC blocked, agent CLI missing. Every one of these will be asked in chat
during preview, and each answer is currently in someone's head.

## relay — 2 items

### P1 · S · Turn on request logging
`app.ts:230` is `Fastify({ logger: false })` — the relay logs **no requests at
all**. There is no correlation ID tying client → relay → daemon, so a field
failure means asking the user for a local file. The daemon side is by contrast
excellent (rotating `FileLogSink`, `cadre daemon logs --follow`), which makes
the relay the blind spot.

### P1 · M · Replace the four-`curl` onboarding with an admin command
Adding teammate #2 currently means an admin hand-running register → login →
create workspace → mint auth-key with `curl` and `jq` from `deploy/README.md`,
then passing a secret over chat. This cost is paid per teammate, which is
exactly what a team preview multiplies.

*Acceptance:* a `cadre invite`-style command (or relay web page) issues an
enrollment credential without hand-rolled `curl`.

## cli — 1 item

### P1 · XS · Remove or deprecate `cadre pair` from `USAGE`
`deploy/README.md` records that `POST /invites` now returns **410 Gone**, yet
`pair` is still the first line of the CLI usage block (`cli.ts:93`). A teammate
reading `--help` top-to-bottom tries the dead command first.

## adapter — 1 item

### P1 · M · Walk `uuid`/`parentUuid` in `claude-tail`
The provider-switching spec §8.7 flags this as *"a live defect, independent of
this design"*: `claude-tail` does not follow the parent chain, so a branched
transcript interleaves branches in file order and subagent (`isSidechain`) turns
are likely folded into the main thread. Mirrored transcripts are a headline
feature; showing them in the wrong order is a correctness bug, not polish.

## cadred — 1 item

### P1 · S · Report that a Codex session cannot be awakened into a terminal
The liveness spec §7 is explicit that this per-vendor gap *"must be reported,
not hidden"* — there is no Codex PTY adapter. Today the limitation is silent,
which reads to a user as a bug in CADRE rather than a known boundary.

## transport — 1 item

### P1 · M · Chunk bulk payloads over P2P
SCTP refuses messages above ~256 KiB, so anything over ~150 KiB cannot cross a
WebRTC data channel in one frame. `seq`/`final` exist in the binary frame
header, but the runtime/distribution spec §7.11 records that *"the sender and
reassembler are not written"* — confirmed absent from
`packages/transport/src/webrtc/`. File reads and writes are the feature that
trips this.

---

# Backlog — no milestone

Real work, deliberately outside the gate. Grouped for review; each would carry
its `comp:*` label and sit in `Backlog` with no milestone.

| Component | Item | Why not Preview |
| --- | --- | --- |
| adapter | Type the vendor-SDK boundary (25 load-bearing `any`, `claude/adapter.ts:58`, `codex-app-server/adapter.ts`) | The one real code-debt finding, but it degrades *our* velocity, not a teammate's experience |
| adapter | Slash-command parity (`supportedCommands`, zero hits repo-wide) | CLI-first parity gap; internal users have the CLI |
| adapter | Provider transplant (Codex→Claude, spec P3); `acp` mode (enum slot, no adapter) | Unbuilt features, not preview blockers |
| desktop | Revisit the 14.6 MB client bundle | Measure first — gated on the packaged-installer number above |
| desktop | Buddy mode: opening a file then switching session closes it | Spec §4 predicts it will be reported as a bug; annoying, not blocking |
| desktop | Default/configurable relay URL in `LoginPanel.tsx:64` | Friction, one line, but the install guide can cover it |
| desktop | External-write file watching (`plugin-fs` ships no watcher) | Stated limitation with a documented seam |
| relay | Single-socket multiplexing across machines | Explicitly a Phase 6 scaling optimization; fine at team scale |
| relay | Metrics/Prometheus | Logging first; metrics matter at more than one deployment |
| security | OS keychain for `~/.cadre/user.json` secret keys (plaintext at `0600`) | Real, but internal threat model tolerates it for preview — **flag for explicit sign-off** |
| security | Append-only audit log; cross-host identity fencing (F1, "specified, not built") | Phase 6 / SaaS-shaped |
| transport | Relay seal cost (883 ms per 10 MiB, pure-JS tweetnacl) | Perf, not correctness |
| transport | TURN over TCP/TLS:443 (configured, untested); IPv6 validation; NAT telemetry | Environmental — needs networks we don't have |
| protocol | Retire the `class` compat mapping; structured error taxonomy in `BinaryFrameHeader.error` | Cleanup behind a shipped seam |
| cli | Make the CLI installable (`private: true`, no `publishConfig`) | Internal teammates can build; matters at public release |
| cli | Device-flow `open` is an optional, uninstalled dep — always prints the URL | Degrades gracefully already |
| docs | Three stale spec status headers (mirror-indexing says "Not yet implemented" — it is; workbench says "gated on spike" — shipped; worktrees says "Draft") | Misleads the next reader; cheap, not blocking |
| cadred | `MirrorDiscovery` holds no persisted state (rebuilt every boot) | Deliberately deferred since Phase 2 |
| archive | Chunk compression, scheduled key rotation, full-text search, non-S3 backends | Spec §14 out-of-scope list, unchanged |

---

## Open questions for review

1. **Is TLS in-scope for an internal preview?** Listed P1. If the relay lives
   only on a trusted VPN you may downgrade it — but `cadre login` posts a
   password, so I would not.
2. **Signed installers.** Excluded above. Without signing, macOS Gatekeeper
   blocks the app and Windows shows SmartScreen — teammates can click through,
   but it costs a support conversation each. Say if that should move in.
3. **Plaintext secret keys** in `~/.cadre/user.json` — backlogged, wants an
   explicit accept rather than a silent one.
4. **Milestone name.** `Preview` assumed. If you prefer `v0.1 preview` or a
   dated form, say so before issues are filed against it.
