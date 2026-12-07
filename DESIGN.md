# CADRE — Architecture

**CADRE = CADRE · Agents · Daemons · Remote Engineers** (recursive acronym, GNU-style: the leading C expands to the name itself; A-D-R-E = the three pillars.)

A multi-agent, multi-machine, multi-human control plane for Claude Code, Codex and experimental
Antigravity sessions. View and steer agent sessions on connected machines with collaborators
using peer-to-peer data channels and encrypted relay fallback.

> Status: Draft v1 · Date: 2026-06-04 · (naming & trademark notes in Appendix B)
>
> **Build status:** The engine, CLI, desktop client, Claude and Codex mirrors, relay presence, machine sharing, WebRTC and multi-machine fan-out are implemented. See §11 for the original phase records.
>
> **Server side:** Caddy routes to three Go services from `services/api`. `cadre-api` owns
> identity, accounts and organizations. `cadre-relay` handles the machine plane, presence,
> archive control and the raw WebSocket ingress at `/relay/v1`. `cadre-registry` handles the
> plugin catalog, publishing and downloads. The raw WebSocket carries the fallback path for
> encrypted frames. The earlier protocol in §11 predates the Go migration, documented in
> [2026-08-16-delete-the-typescript-relay](./docs/superpowers/specs/2026-08-16-delete-the-typescript-relay.md).
>
> **Machine side:** The 21-crate Rust workspace in `crates/` contains the engine, CLI, vendor
> drivers and transport and machine subsystems. The desktop app bundles the `cadre` binary as a
> sidecar. Managed Claude Code sessions use the supervised Claude Agent SDK host in
> `packages/claude-host`. See §4.1, §4.5 and §12.

## 1. Vision & Scope

Build a system where:

- **Multi-agent** — many Claude Code / Codex sessions run in parallel.
- **Multi-machine** — those sessions run across different machines (your desktop, a teammate's box, a VM), all visible from one client.
- **Multi-human** — multiple people can view the same live session and send messages to it, with presence and attribution.
- **Remote view + send** — list sessions on other machines, open a live transcript, and inject messages.

### Locked decisions (from scoping)

| Decision | Choice | Implication |
| --- | --- | --- |
| Hosting | Self-hosted single team now → hosted SaaS later | Server must be simple to self-host; design for multi-tenancy later |
| Transport | Relay signaling and WebRTC data channels | The relay forwards encrypted session frames when the data channel is unavailable |
| Sessions | Full control of app-spawned + read-only mirror of human-started | Two session classes (see §6) |
| v1 client | Desktop (Win / macOS / Linux) | Single desktop client first; mobile/web later |
| Trust | **Per-workspace trust mode**: `trusted` (default) or `private` (zero-trust E2E, #981) | Workspaces declare an immutable `trustMode` (`trusted` or `private`, §10). In `trusted` workspaces the relay may hold grant keys and enforce authz; in `private` workspaces the relay sees only ciphertext, holds no keys, cannot downgrade pinned clients/daemons, and sharees require an owner-signed share list (#941) |

**Carve-out (Phase 6 transcript archival, T2 onward):** workspaces may opt into durable, end-to-end-encrypted archival. The relay and its object store (Garage, bundled; or any S3-compatible store) retain `secretbox(K_s)` ciphertext + metadata (manifest, chunk index/size, vendor, parent session). They hold no key they can open: `K_s` is sealed only to authorized humans, the session owner's `UPK`, optionally `OPK` for org recovery, and to shared device key grants. This is opt-in (`archiveEnabled`), per-workspace, and bounded; the live-only "relay never retains payloads" decision holds for everything else. See `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` section 13.

### Out of scope for v1

- Mobile / web clients (architecture leaves room; not built first).
- Cloud session migration (Omnara-style).
- Voice.
- Multi-tenant billing / org management.

## 2. Prior Art — What We Reuse vs. Build

Projects evaluated during research. None covers our exact intersection (multi-machine and live multi-human and P2P), but each solves a piece worth borrowing — and the name-collision search surfaced two especially high-value references (Orca, Mycelium).

| Project | Multi-machine | Multi-human (live) | Transport | Agent integration | License |
| --- | --- | --- | --- | --- | --- |
| stablyai/orca | ✅ fleet of agents; SSH to remote machines | ⚠️ parallel agents, not live co-presence | desktop/mobile app; SSH | runs any coding agent (Claude Code/Codex) | MIT |
| clay (chadbyte/clay) | ❌ single-host (Tailscale for remote) | ✅ live co-presence ("drop into each other's sessions") | direct browser↔daemon, no relay | SDK/app-server adapter (YOKE) — does not wrap CLI | MIT |
| Happy (slopus/happy) | ✅ machine-UUID routing | ❌ single-user, multi-device | E2E-encrypted relay (socket.io) | wraps CLI as proxy | MIT |
| Multica (multica-ai/multica) | ✅ distributed daemons → central backend routing | ❌ async task board only | central WS relay | daemon spawns CLI | Apache-2.0 |
| HumanLayer ACP (humanlayer/agentcontrolplane) | ✅ K8s pods (cluster, not laptops) | ⚠️ async approvals (Slack/email), not live | K8s events / etcd | own runtime (LLM+MCP), not Claude Code/Codex | Apache-2.0 |
| Anthropic Remote Control (native) | ✅ | ❌ single session/connection | Anthropic API relay (outbound HTTPS) | built-in | proprietary |

### Reuse vs. build verdict

**Study closely (closest prior art):**

- **stablyai/orca** — the nearest thing to CADRE: an MIT, desktop+mobile, run-any-coding-agent, parallel-fleet IDE with SSH-to-remote-machines. Mine it for UX, fleet management, and worktree-per-agent patterns. Closest competitor — know it cold.
- **clay** — the live multi-human model ("drop into each other's sessions") and the adapter integration approach (speak the Claude Agent SDK + Codex app-server protocol natively instead of wrapping the CLI). MIT.

**Borrow / lift (components):**

- **Happy** → the E2E-encryption / zero-trust relay model (tweetnacl, QR pairing, field-level encrypted metadata, machine-UUID rpc-call routing). MIT.
- **Multica** → the multi-machine routing pattern (per-machine daemons each advertising capabilities to a backend that dispatches work).
- **HumanLayer** → the async human-in-the-loop approval primitive (ContactChannels over Slack/email) for when no human is actively watching a session (see §7/§10).
- **threefoldtech/mycelium** → a candidate encrypted P2P overlay network (E2E-encrypted IPv6 overlay, Rust, no central infra) — evaluate as the transport layer instead of, or alongside, hand-rolled WebRTC (see §5).

**Build (no usable prior art):**

- The multi-machine + live-multi-human intersection — our core differentiator.
- The P2P data path with the relay demoted to signaling.
- Read-only mirroring of human-started sessions (transcript tail + PTY mirror) — others only mirror sessions they own.

> Note on the name: humanlayer/agentcontrolplane already owns "Agent Control Plane"/"ACP" — a different paradigm (K8s operator orchestrating autonomous server-side agents with its own runtime). CADRE deliberately avoids that name while still borrowing HumanLayer's approval primitive.

## 3. High-Level Architecture

Three tiers. The relay is for discovery + signaling only; session data flows peer-to-peer.

```
                    REMOTE ENGINEERS (CLI + desktop clients)
            ┌──────────┐  ┌──────────┐  ┌──────────┐
            │ Client A │  │ Client B │  │ Client C │
            └────┬─────┘  └────┬─────┘  └────┬─────┘
                 │             │             │
                 │   1. auth, presence, discovery, signaling (ciphertext only)
                 └──────────────┼─────────────┘
                         ┌───────▼────────┐
                         │  cadre-relay    │   control plane (self-hosted now, SaaS later)
                         │  SIGNALING /    │   • auth  • machine & session registry
                         │  DISCOVERY      │   • presence  • SDP/ICE exchange
                         │  (never sees    │   • TURN fallback coordination
                         │   payloads)     │
                         └───────┬────────┘
                                 │   1. signaling
            ┌────────────────────┼────────────────────┐
            │                    │                    │
            │   2. P2P data path (WebRTC or encrypted overlay, E2E) — session I/O
            │   ◄────────────────┼────────────────────►
            │                    │                    │
        ┌──▼─────────┐   ┌──────▼─────┐      ┌────────▼───┐
        │ cadred     │   │ cadred     │      │ cadred     │   MACHINES (DAEMONS)
        │ (machine 1)│   │ (machine 2)│      │ (machine 3)│
        │ ┌────────┐ │   │            │      │            │
        │ │ Adapter│ │   │   ...      │      │   ...      │
        │ │ (YOKE) │ │   │            │      │            │
        │ └───┬────┘ │   │            │      │            │
        │  Claude SDK│   │            │      │            │
        │  Codex app-│   │            │      │            │
        │  server    │   │            │      │            │
        │  = AGENTS  │   │            │      │            │
        └────────────┘   └────────────┘      └────────────┘
```

**Connection model:** daemons (cadred) and clients dial outbound to cadre-relay (no inbound ports). The relay authenticates them, lets clients discover machines/sessions, and brokers the peer handshake. Once a peer connection is established, session transcript/input flows directly between client and daemon (or daemon↔daemon), encrypted end-to-end. The relay only carries ciphertext signaling + routing metadata.

## 4. Components

**Client topology — one engine, thin clients.** CADRE's value is the engine (cadred + adapter + @cadre/protocol), not any single UI. Every front-end — the cadre CLI (§4.5) and the Tauri GUI (§4.4) — is a thin client that speaks the same protocol over the same transport, holding zero business logic of its own. Build the cheapest client (CLI) first to prove and pin the engine's contract, then add the GUI as a second consumer. Mirrors how Claude Code (Agent SDK engine + CLI + Remote Control) and clay/Happy (daemon + attaching clients) are structured.

### 4.1 Machine Daemon (cadred) — the "D" in CADRE

A long-running per-machine process. Responsibilities:

- Register the machine with the relay (machine UUID + public key + capability list: which agent CLIs/SDKs are installed — borrowed from Multica's runtime-advertisement model).
- Spawn and supervise app-managed agent sessions via the adapter (§4.2).
- Discover and mirror human-started sessions (§6).
- Terminate peer connections from authorized clients; stream session events out and accept input in.
- Enforce local permission/approval prompts and route them to humans (§7).

**Language: Rust.** The original choice was TypeScript/Node — first-class Claude Agent SDK, matching clay/Happy, with Python a viable alternative (Omnara precedent). It shipped for a year as `packages/daemon` and has been deleted.

The argument for the port was distribution, not performance: a Node daemon obliged every user to have Node ≥ 22 on their machine, because no runtime was bundled (§4.4's engine resolution, and the `CADRE_NODE` escape hatch, existed only to manage that). A self-contained binary deletes the requirement and the class of support burden that came with it. The Agent SDK access that motivated TypeScript is preserved through a supervised Node host that drives the vendor's own SDK (`packages/claude-host`), which replaced the hand-written Rust control-protocol driver (`crates/cadre-claude-sdk`, deleted 2026-10-03).

`crates/cadred` is the composition root and `crates/cadre-daemon` the session core; the desktop app bundles the `cadre` binary as a sidecar and starts it.

### 4.1a Daemon, binding, machine — three words that are not synonyms

These three are used interchangeably in conversation and they name different objects at different layers. Nothing is being renamed — the vocabulary is what it is, and a rename would touch the protocol, the schema, the CLI's verbs and every doc that references them. What follows is what the words already mean.

- **daemon** (`cadred`) — a **process on a box**. It holds the port lock (§7.6), executes sessions, owns the terminals, and reads `~/.cadre`. It has **no relay identity of its own**: nothing about a daemon is registered anywhere, and the relay never sees one.
- **binding** — a **local credential file**, `bindings/<bindingId>.json` at mode `0o600`, pairing this daemon-and-account with **one relay, one machine id and one workspace**. It carries its own keypair. A daemon may hold many, and each one is exactly one relay uplink (`crates/cadred/src/bindings.rs`). Bindings are read continuously, not at boot: writing one is how a machine comes online.
- **machine** — a **row on the relay**. `Machine` is `id`, `publicKey`, `name`, `ownerUserId` and a nullable `workspaceId` (`services/api/migrations/00003_public_baseline.sql`), created by redeeming a workspace auth key at `POST /enroll/machine`. It is paired 1:1 with a binding by that keypair — `UNIQUE ("publicKey")` is what makes the pairing exclusive.

#### A "machine" is not a computer

It is **one enrolled identity of a computer, in one workspace, on one relay**. One box running one daemon can be several machines with different ids and different keys, and **the relay cannot tell they are the same box**: every enrolment mints a fresh keypair, so every enrolment is unique by construction, and no column on `Machine` identifies the host. The physical box has no identity in this model at all.

That is not a curiosity, because of one asymmetry:

- **Projects are daemon-scoped.** `cadred` builds one `ProjectManager` over `state_dir/state.json` with `worktree_root = state_dir/worktrees`, before any binding exists, and shares it with every uplink.
- **Checkouts and sessions are machine-scoped.** `ProjectCheckout.machineId` and `Session.machineId` are `text NOT NULL`, and `ProjectCheckout` carries no unique index at all.

So two bindings for one workspace advertise **the same local directory as two checkouts under two machine ids**, and nothing on either side can tell they are one path on one box. Which is why the rule is **one daemon, one machine, one workspace** — keyed on `(relayUrl, workspaceId, accountId)`, enforced locally at the enrolment site (`cadred::paths::binding_serves`, applied in `cadre_cli`'s `run_enroll_machine`) because the relay has no way to enforce it. `accountId` is part of the key deliberately: two humans sharing a box get separate machine rows, since collapsing them would mean sharing a private key between accounts.

Enforcement is **idempotent reuse, not refusal**: enrolling again for a tuple that already has a binding hands back the ids it already has. And a binding with an empty `workspaceId` — one predating the field, or one whose key named no workspace — matches every workspace on its relay, which is the same rule the GUI applies when deciding whether to offer the "add this machine" row.

Finally, note that the repo uses "machine" in the *other* sense too, meaning the box: issue #203's "hold many accounts per machine" is about one computer, not one relay row. Renaming is deliberately not being done now; reading which sense is meant is the cost of that.

#### What a machine is called (2026-09-02)

The same asymmetry decides how naming works, because a name is wanted at both layers and they are not the same fact. A **box** has one name its operator picked; a **machine row** is per workspace, and two workspaces may reasonably disagree about what to call the same box. So there are two values and a rule joining them:

- **The daemon's default** — `machine.name` in `~/.cadre/config.json`, absent by default, edited from the app's own settings or by hand. It is advertised on `uplink.hello`'s `defaultName` and, when it changes while the uplink is up, on an `uplink.machine.name` frame. That frame exists rather than a second hello because a hello re-claims the writer lease (§10.1.2) and losing that claim closes the socket — a rename must not be able to disconnect a machine.
- **The workspace's override** — `Machine.nameOverride`, nullable, written by `PATCH /machines/{id}` and cleared by the same route with `{"name": null}`. Gated on `CanManage` over the machine scope rather than the owner-only rule the fence and share routes use: a workspace manager who can already rewrite everybody's access to a machine can name it.
- **The effective name** is `COALESCE("nameOverride", name)`, resolved in `toMachineInfo` — the one place a `MachineInfo` is made — so `GET /machines`, `registry.machine.online` and the new `registry.machine.updated` cannot disagree. A workspace with no override **follows** the default and moves when it moves.

**Absence is a value, and it is the whole of the compatibility story.** A daemon with nothing configured advertises no name, and the relay answers that by leaving the stored default exactly where it is. Reading the silence as "call me by my hostname" would rename every machine enrolled with `cadre login --name` the first time an upgraded daemon connected. Clearing the setting therefore means *stop steering*, not *undo*.

`--name` at enrolment is consequently the machine's **initial default** rather than an override, and `cadre login`/`cadre machine add` default it to the configured value before falling back to the hostname — so a box named once is named for every workspace it later joins. See `docs/superpowers/specs/2026-09-02-machine-name-design.md`.

### 4.2 Agent Adapter Layer ("Adapter") — the "A" in CADRE

Borrowed from clay's YOKE approach — speak the protocols natively rather than scraping a wrapped CLI:

- **Claude Code** → drive via the Claude Agent SDK in headless streaming mode:
  - `--output-format stream-json` for structured real-time events out.
  - `--input-format stream-json` to push new user messages in (this is "send messages on them").
  - session resume for reconnect.
- **Codex** → drive via its app-server protocol / non-interactive exec mode.

Normalize both into a single internal event/command schema (§8) so clients are vendor-agnostic. Load CLAUDE.md / AGENTS.md per session.

Why adapter over CLI-wrapping: cleaner structured events, reliable bidirectional input, and easier permission interception. clay validates this path; Orca's "run any coding agent" model is a second data point.

### 4.3 Signaling / Discovery Relay (cadre-relay)

Deliberately "dumb" (Happy philosophy — ~1.3k LOC reference exists). Responsibilities:

- **Auth** — humans and machines (public-key challenge/response). For SaaS, consider Ory Hydra (OIDC) as a drop-in.
- **Registry** — which machines are online, which sessions exist, capability advertisements.
- **Presence** — who is viewing what.
- **Handshake brokering** — relay SDP offers/answers + ICE candidates (or overlay join info) between peers. *Implemented (Phase 4a):* a pair-scoped `signal` forward, relay-stamped `senderUserId` on client→machine signals, targeted machine→client routing.
- **TURN coordination** — hand peers a TURN credential for the relay-fallback path (§9). *Implemented (Phase 4a):* `GET /ice-servers` issues STUN plus ephemeral HMAC TURN credentials (coturn `use-auth-secret`).

Stores only ciphertext metadata + routing info. Never session payloads.

Stack (2026-08-16): **Go** (`net/http` + `coder/websocket`) + Redis (pub/sub, cross-node fan-out, and the org projection bus) + Postgres (registry, goose migrations). It was Node + Fastify + socket.io + Prisma until the Go migration, which mirrored Happy so code could be lifted; nothing is lifted from Happy any more and the wire is this repository's own (`docs/relay-ws-protocol.md`). Self-host via Docker now; same service multi-tenants later for SaaS.

**Scope boundary:** the relay verifies API-issued credentials and handles machine and session
routing, presence, signaling, and encrypted forwarding. Identity and plugin publishing live in
sibling services. See §4.6.

### 4.6 Application API and plugin registry

**Decision (2026-06-11):** product-level features served over REST — issue/task tracking (Multica-style task board), and later things like audit dashboards or billing — do **not** go into cadre-relay. They live in sibling services (working name `cadre-api`, a separate package, e.g. `services/api`).

**Built, 2026-08-16, and not in the shape below.** `cadre-api` exists at `services/api` and holds identity, accounts, tokens, devices, recovery and the org model — the boundary this section drew, in the direction it drew it, with the relay left holding only what sits on the connection path. Three of the four bullets that follow were overtaken by the Go migration and are kept because the reasoning that produced the boundary is still the reasoning that holds it:

- **The stack is Go, not "TypeScript + Fastify".** The polyglot rewrite this section warned about happened deliberately and schema drift is fenced instead of avoided: `services/api/migrations` owns the schema outright, and the drift check runs against a committed reference dump.
- **Identity is not shared by extracting a package — `cadre-api` *is* the issuer.** It signs Ed25519 tokens and publishes the key set at `/.well-known/jwks.json`; `cadre-relay` verifies against that document and mints nothing. One issuer, many verifiers, as intended, by a different mechanism.
- **The two do not mount in one process.** They are separate containers behind a Caddy that routes by path prefix (`deploy/caddy/Caddyfile`), which is what makes the ownership boundary observable rather than a convention.

`cadre-registry` is a separate Go service mounted at `/registry/v1`. It owns the plugin
catalog and publishing metadata in PostgreSQL and uses object storage for package archives.
See [self-hosting](./deploy/README.md) for the registry profile.

The original shape, as recorded on 2026-06-11:

The rule of thumb: **the relay only contains what must sit on the connection path** (auth issuance, machine/session registry, presence, handshake brokering, ciphertext forwarding). Its Phase 4 trajectory is to *shrink* into a thin signaling plane; an issue tracker is the opposite kind of component — a product application with its own data model and growth curve. Split along domain boundaries, not infrastructure layers: user management + connection handling stay together in the relay (they share the auth/presence hot path), while a task board is a genuinely separate bounded context.

Shape of a cadre-api service when one lands:

- **Same stack, separate app** — TypeScript + Fastify, its own routes and its own Prisma models (shared Postgres instance is fine; shared tables are not). Keeps the §12 TS-first posture and consumes `@cadre/protocol` directly — no polyglot rewrite, which would reintroduce schema drift.
- **Share identity, don't duplicate it** — the relay stays the identity provider. Extract token verification from `packages/relay/src/auth.ts` into a shared package (e.g. `@cadre/auth`) so API services verify relay-issued tokens locally (one issuer, many verifiers; no per-request network call).
- **Relay client for anything live** — when a task spawns a session on a machine, the API service goes through the relay's existing brokering (`session.spawn` etc.) like any other client; live task-board updates ride the relay's socket layer as new `@cadre/protocol` message types. No second WebSocket stack.
- **Deployment stays simple** — two Fastify apps can mount in one process/container for the self-host story and split into separate deployments later if scaling needs diverge. The boundary that matters is in the code; the process boundary is a deployment detail decided late.

### 4.4 Desktop Client — for the "Remote Engineers"

- Lists machines → sessions (with live presence badges).
- Opens a live transcript view; sends messages; answers permission prompts.
- Establishes peer data channels to the relevant daemon(s).

Stack (decided): React + TypeScript UI in Tauri 2 for desktop v1. The UI is web tech, so it reuses ~as-is for a web PWA and for the phone app — which is **Capacitor 8, not Tauri's mobile targets** (amended 2026-10-26, below). The client side of the P2P data path is free and pure-TS — the OS webview exposes RTCPeerConnection directly, so no native binding is needed on the client; only the daemon needs one (`crates/cadre-webrtc`).

**This is why the front end stays TypeScript, and why three shared packages stay with it** (§12 names a fourth, `@cadre/adapter`, which stays for a related but distinct reason). The client runs in two modes — the Tauri native window and a plain browser served by the gateway. In browser mode there is no Rust process in the page, so `@cadre/protocol` (types), `@cadre/transport` (the client half of the wire) and `@cadre/crypto` (E2E crypto in the webview) must remain TypeScript regardless of how far the daemon port goes. They sit outside `packages/client` because the TypeScript daemon shared them until it was retired (#202) — not because they are daemon code. Nothing under `crates/` imports them: `crates/cadre-protocol` is generated from the JSON Schema `packages/protocol` emits and never reads the TypeScript (§12).

Why not the alternatives: React Native was rejected because v1 targets Windows, macOS and Linux.
Electron covers those desktop platforms at a higher runtime cost. The Tauri shell is a standalone
crate with its own lockfile and path dependencies on `cadre-protocol` and `cadre-transport`.
The client uses `packages/assistant-ui-base` for its Base UI integration with assistant-ui.

**Amended 2026-10-26 — the phone app is Capacitor 8, not Tauri 2's mobile targets.** Tauri mobile has no credible push-notification path and puts a Rust rebuild in the phone's inner dev loop; Capacitor wraps the same web build and makes push a plugin away. The app is a third `Platform` (`capacitor`) behind the phone shell in `packages/client/src/mobile/` — the same shell the PWA uses, built with `vite build --mode capacitor` — differing from the browser build in where it keeps credentials (Keychain / Keystore), how it opens links, and its native shell; native projects live in `packages/client/ios` and `packages/client/android`. v1 is foreground-only: it connects while open and posts no notifications. Desktop stays Tauri. Design: `docs/superpowers/specs/2026-10-26-mobile-client-capacitor-redesign.md`; the reasoning against Tauri mobile and React Native: `docs/superpowers/specs/2026-08-08-mobile-client-capacitor-design.md`.

### 4.5 CLI Client (cadre) — first front-end + permanent control surface

A thin, line-oriented client over @cadre/protocol. Built before the GUI (cheapest way to prove the engine) and kept permanently. **Rust on `main`** (`crates/cadre-cli`): the port landed in #174 and `packages/cli` was deleted with it, so one binary is both the CLI and the daemon, and the desktop app runs that binary as a bundled sidecar (§4.4). Two enduring jobs:

- **Reference / test client:** spawn a session, stream events to stdout, pipe stdin → session.input, answer permission prompts. Drives integration tests headless in CI.
- **Daemon-control + headless surface:** `cadre up` (start cadred), `cadre login`, `cadre attach <session>`, `cadre ps`. Essential for the multi-machine story — start cadred on a remote VM and attach from a terminal (where no GUI exists).

Constraints (keep it thin):

- Zero business logic not already in the daemon — it only speaks the protocol.
- No rich/full-screen TUI in v1 (panes, scrollback, mouse) — nearly as costly as the GUI and a known rabbit hole. Stay line-oriented; a fancy TUI is an optional later client.
- The protocol (§8) is designed for the full GUI's needs from day one (presence, attribution, permission events); the CLI simply exercises a subset, so nothing has to be re-cut when the GUI lands.

## 5. P2P Transport — the data path

Goal: session payloads never touch the relay; direct, E2E-encrypted peer links.

**Option A — WebRTC (CHOSEN):**

- **Data channels:** RTCDataChannel (SCTP/DTLS) carry the session event/command stream. DTLS gives transport encryption; we add an application-layer E2E key (§10) so even a malicious TURN/relay sees nothing.
- **Signaling:** relay exchanges SDP + ICE candidates (§4.3).
- **NAT traversal:** ICE with STUN for host/srflx candidates.
- **Fallback:** when direct/STUN fails (symmetric NAT, strict firewalls), relay through TURN (sees only ciphertext). This is the pragmatic answer to why Happy/Omnara stayed relay-only — we keep that reliability as a fallback while defaulting to true P2P.
- ~~**Risk:** WebRTC in a Node daemon needs a native impl (e.g. node-datachannel/werift). Validate early (§11, Phase 4) — riskiest piece.~~ **Retired (2026-06-10):** the P2P spike round-tripped a real protocol message browser ↔ Node daemon via `node-datachannel` (prebuilt binary, no build friction) *and* browser ↔ Rust `webrtc-rs` peer. See the spike findings.

**Option B — Encrypted overlay network (DROPPED for the data path):**

- threefoldtech/mycelium (Rust) provides an E2E-encrypted IPv6 overlay with no central infra and built-in routing — potentially replacing the WebRTC+STUN+TURN stack with a single mesh layer. Pro: simpler peer addressing, encryption built-in. Con: extra runtime dependency, less ubiquitous than WebRTC in browsers (matters when web/mobile clients arrive).
- **Spike result (2026-06-10):** two local nodes peered and delivered a real CADRE payload E2E (`--no-tun`, no admin) — it *works* daemon↔daemon, but a web/mobile client **cannot natively join the mesh** (needs a native node + TUN; its HTTP message API is localhost-only). That disqualifies it as the client-facing data path. Kept only as a possible daemon↔daemon relay-less fallback if a browser-free multi-machine use case appears.

**Decision (2026-06-10, P2P spike):** Phase 4 commits to **WebRTC data channels with `node-datachannel` in-process in the daemon** (browser/webview side uses native `RTCPeerConnection`). A Rust `webrtc-rs` peer is the **validated fallback** if the data path ever needs to move out-of-process (§12 sidecar). Mycelium is dropped for the data path. Evidence + comparison: `docs/superpowers/specs/2026-06-10-p2p-spike-findings.md`.

> **Superseded in part (2026-08-18), kept as the record of why.** The comparison and the choice of WebRTC still hold; what carries the daemon's half no longer does. With the Node daemon retired (#202) the validated `webrtc-rs` peer stopped being a fallback and became the data path as `crates/cadre-webrtc` — still in-process, still no IPC. `node-datachannel` has **not** left the tree: it remains the Node-side peer factory in `packages/transport` (`src/webrtc/node-peer.ts`, the `@cadre/transport/webrtc-node` subpath) and is still exercised by that package's loopback test in CI, which is why §11's Phase 4 record below reads as written and is still accurate. What it no longer has is a shipping consumer, since the daemon that used it is gone. The client side is unchanged: the webview's native `RTCPeerConnection`.

**Implemented in Phase 4:** A WebRTC data channel carries `relay.frame` envelopes between the
client and daemon. The relay forwards signaling to establish the channel. The client prefers
direct WebRTC, then WebRTC through TURN, then `frame` messages on the raw WebSocket at `/relay/v1`.
Both data paths carry encrypted session frames. See [the relay wire protocol](./docs/relay-ws-protocol.md)
and §11.

## 6. Two Session Classes

### 6.1 App-managed (full control)

Spawned by cadred via the adapter. Full bidirectional view + send. Primary mode. Clean because the daemon owns the process and the structured stream.

### 6.2 Human-started (read-only mirror)

A session a human launched themselves in a terminal. We observe, not control:

- **Transcript tail** — watch `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` (Claude Code) / equivalent for Codex; stream appended events.
- **Optional PTY mirror** — VibeTunnel-style terminal mirroring for raw output.

Marked read-only in the UI; "send" is disabled. Offer a "fork/resume into an app-managed session" action as the upgrade path.

This split is consistent with all prior art: nobody reliably injects into a foreign interactive TUI.

## 7. Multi-Human Collaboration Model — the "R(emote) E(ngineers)" core differentiator

Borrowed in spirit from clay's "drop into each other's sessions," made explicit:

- **Presence** — relay tracks who is viewing each session; clients render avatars/cursors.
- **Concurrency / turn-taking** — a session is a shared channel. Choose a model:
  - Default: shared chat queue — any participant may send; messages are ordered by the daemon (single source of truth) and attributed to the sender.
  - Optional: soft turn-lock — a "holding the keyboard" token to avoid two humans typing competing instructions mid-turn; auto-released on timeout.
- **Attribution** — every injected message carries the human's identity; rendered inline and stored in the transcript.
- **Approvals routing** — Claude Code/Codex permission prompts surface to viewers; any authorized human (or a designated owner) can approve/deny; the decision broadcasts. Audit who approved what.
  - **No deadline on the human; a mandatory one on the plumbing (issue #142, decided 2026-08-18).** Where an approval expires is a routing decision, and it splits by *who is being waited on*. A **human's decision is unbounded**: multi-human routing exists so someone on another continent can answer minutes later, measured as accepted (an `allow` 70 s after the ask ran the tool, `cadre-claude-sdk/tests/live.rs` before that crate was deleted; `packages/claude-host/test/live-account.test.mjs` carries the corresponding case now — **not** `live.test.mjs`, which the first wording named wrongly, and not a file any scheduled job runs, so an earlier sentence here that said the drift job carried it was false), and a bound here would silently convert a slow approver into a denial. An ask nobody answers therefore holds its tool call until something other than a clock ends it — the CLI withdrawing it, a later ask superseding it, no approver being attached, or the session ending — which is fail-safe: the tool does not run and the session is still stoppable. The **machine-to-machine RPC underneath it is bounded**: `interrupt` and `set_model` time out at a fixed 120 s (`CONTROL_TIMEOUT`, `crates/cadre-adapter/src/claude_host/session.rs`) and the error names **which subtype** went unanswered, because a stranded waiter there is a permanent silent hang inside the daemon rather than a person taking their time. **Two properties this sentence used to promise that the host driver does not deliver, stated rather than left to be discovered:** the bound is a **compile-time constant, not configurable**, and the error names the subtype and the elapsed seconds but **not the `request_id`** — the frame id is consumed by the JSON-RPC correlator and is not carried back to the caller. The deleted `cadre-claude-sdk` had both, so these are losses from the port rather than design decisions; restoring them is a small change nobody has needed yet, and an earlier version of this line claimed them anyway. Two rules, not one applied twice — conflating them is how the wrong fix gets built. **Plumbing: whichever layer owns the round trip bounds it**, since nothing underneath ever will. **Human decisions: a deadline exists only where a layer underneath already forces one** — nothing forces an answer on the SDK path, so none is invented; on the `pty` path Claude kills its own hook at 900 s and then runs the tool regardless, so CADRE's gate must deny first and does, at 600 s. A timeout on the RPC side reports "unanswered", never "undone": the frame was queued before the clock started and may still take effect.
  - **Interception is best-effort: it happens only when the vendor CLI asks.** A CLI configured to approve its own tool calls never emits the request CADRE intercepts, so nothing surfaces to viewers, no decision is recorded, and the audit trail simply has no entry — a session that routed zero approvals looks exactly like one where nothing needed approving. Measured on the **SDK** path and accepted there; the `pty` path holds against the same setting by construction. This is an **accepted boundary** of the model, not an oversight; §10 states the class, which paths it applies to, and the reasoning.
- **Async fallback (HumanLayer pattern):** when no human is actively viewing, route the approval to a ContactChannel (Slack/email) so an authorized engineer can approve out-of-band. Evaluate the HumanLayer SDK rather than building this from scratch.
- **Roles** — at minimum: owner (machine controller), collaborator (send + approve), observer (read-only). Maps onto clay's "non-devs can read and ask." Chorus-AIDLC's fine-grained permission grid (resources × actions) is a reference if richer scoping is needed.

## 8. Message / Event Schema (internal, vendor-agnostic)

All payloads E2E-encrypted; the schema is what peers exchange over the data path (and what the adapter normalizes both vendors into).

```jsonc
// Daemon → Client (events)
{ "type": "session.event", "sessionId": "…", "seq": 1423, "ts": "…",
  "event": {
    "kind": "assistant_text" | "tool_call" | "tool_result"
          | "permission_request" | "status" | "error" | "transcript_line",
    "data": { /* normalized from Claude SDK / Codex app-server */ } } }

{ "type": "session.list.result", "sessions": [ /* SessionSummary[] */ ] }   // reply to session.list

{ "type": "session.lifecycle", "sessionId": "…",
  "change": "created" | "ended" | "error", "summary": { /* SessionSummary */ } }

// SessionSummary
{ "sessionId": "…", "machineId": "…", "vendor": "claude" | "codex", "cwd": "…",
  "status": "running" | "ended" | "error", "startedAt": "…", "lastSeq": 1423 }

{ "type": "presence", "sessionId": "…", "viewers": [ { "userId": "…", "name": "…", "verified": true } ] }   // built (Phase 0c); `verified` true = relay-authenticated

// Client → Daemon (commands)
{ "type": "session.input", "sessionId": "…", "userId": "…",
  "text": "…", "clientMsgId": "…" }              // attributed user message

{ "type": "permission.decision", "sessionId": "…", "requestId": "…",
  "userId": "…", "decision": "allow" | "deny", "scope": "once" | "session" }

{ "type": "session.spawn", "machineId": "…", "vendor": "claude" | "codex",
  "cwd": "…", "args": { /* … */ } }

{ "type": "session.list" }                                     // request the session roster

{ "type": "session.attach", "sessionId": "…", "fromSeq": 0 }   // subscribe + replay from seq

{ "type": "turn.acquire" | "turn.release", "sessionId": "…", "userId": "…" }   // designed; not built
```

- `seq` per session enables ordered replay after reconnect; `session.attach`'s `fromSeq` requests replay from a given point.
- `clientMsgId` enables idempotent send / dedupe.
- **Implemented (Phase 1a/1b):** `session.event`, `session.list.result`, `session.lifecycle`, `SessionSummary`, `session.input`, `permission.decision`, `session.spawn`, `session.list`, `session.attach` — as Zod schemas in `@cadre/protocol`, which is the authoring format for all three languages: it emits a JSON Schema artifact from which the Go and Rust types are generated, so a schema change reaches `services/api` and `crates/cadre-protocol` by regeneration rather than by hand. `presence` is built (daemon-local in Phase 3a, relay-authenticated in Phase 0c — viewers carry `verified`); `turn.*` remains designed but unbuilt (Phase 3).

## 9. Connectivity & NAT Traversal

| Path | When | Sees plaintext? |
| --- | --- | --- |
| Direct P2P (host/srflx via STUN, or overlay) | Default, traversable NAT | No (E2E) |
| TURN relay fallback | Symmetric NAT / strict firewall | No (E2E ciphertext only) |
| Signaling relay (cadre-relay) | Always (handshake) | No (signaling + ciphertext metadata) |

All daemons/clients connect outbound only. No inbound ports, no port-forwarding.

**Validated (2026-06-10)** by the NAT traversal spike: across two real NATs (an uncharacterized office/home NAT ↔ carrier 5G CGNAT) the direct srflx path failed (symmetric-NAT inference on the mobile side) while the forced-TURN fallback carried a real `session.list` round-trip immediately. Consequence: for mobile-side peers TURN is a **primary path**, not a rare fallback — Phase 4 must always provision TURN, and the Phase 0 relay should pair with a coturn and hand out (ideally ephemeral) TURN credentials. This matches industry practice (Telegram call relays, Tailscale DERP): direct P2P is an optimization over an always-available relay floor. **IPv6** is deliberately not a separate spike: ICE gathers/prefers v6 automatically and v6↔v6 often goes direct where v4 CGNAT can't (a TURN-cost reducer, not an architecture input) — confirm opportunistically or via Phase 4 telemetry. Evidence: `docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md`.

**Implemented (2026-06-12, Phase 4):** the relay always provisions TURN (`GET /ice-servers`, ephemeral coturn `use-auth-secret` credentials; `deploy/` runs coturn alongside the relay), both ends log the selected candidate pair and the active data path (`direct` / `relay-turn` / `relay-socket`), and a **relay-only mode** (`cadre spawn --relay-only`, a desktop setting, or machine-wide `CADRE_RELAY_ONLY`) restricts ICE to TURN candidates so mutually-untrusted collaborators never learn each other's IPs (§13).

## 10. Security & Zero-Trust

This is remote code execution as a feature. Treat every "send" as authorizing command execution on someone's machine.

- **Workspace trust mode — `trusted` (default) and `private` (zero-trust E2E, #981).** Every workspace carries an immutable `trustMode` (`WorkspaceTrustMode` in `packages/protocol/src/primitives.ts`, the `Workspace."trustMode"` column). Migration `00032` widens the check constraint to allow `'trusted'` and `'private'`, enforces immutability via a `BEFORE UPDATE` trigger (`Workspace_trustMode_immutable`), prevents `private` workspaces from being `public` (`Workspace_private_not_public`), and adds `MachineShareManifest` for owner-signed share lists:
  - **`trusted`** — the default. The relay operator is trusted with the workspace's sessions: TLS (DTLS on the WebRTC path) protects traffic in transit, and **the relay's authorization is what keeps members apart** — which makes the relay's authz, abuse controls and hardening load-bearing rather than defence in depth, and makes a relay compromise a route to every enrolled machine. Enrolling a machine into a `trusted` workspace requires explicit owner consent (desktop confirmation checkbox, interactive CLI `[y/N]` prompt on TTY, or `--trust-relay` in non-interactive CLI calls; key-based enrolments send `requirePrivate: true` first so a trusted key is refused `409` without spending the key until consent is given).
  - **`private`** — zero-trust, end-to-end encrypted (`cadre workspaces create <name> --private` or **Private (end-to-end encrypted)** in the desktop dialog). The relay sees only ciphertext, holds no session or archive grant keys, and the workspace cannot be made `public`. Both halves pin `private` locally against downgrade:
    - **Daemon (`crates/cadred`, `crates/cadre-forwarder`)** persists `trustMode: "private"` on the binding file; a private binding refuses any relay grant-key offer (recording a `"@relay"` trust alert) and never seals scope or archive keys to the relay.
    - **Client (`packages/client/src/relay/workspaceTrustPins.ts`, `packages/transport`)** pins `(relayUrl, workspaceId)` in `localStorage` on first observation of `private`, keeps `allowRelayKey: false` (never fetching `/relay-key` or accepting relay-sealed grants) even if the relay later claims `trusted`, and surfaces a downgrade alert in Workspace settings. Switching `private -> trusted` requires explicit re-enrolment.
    - **Owner-signed share-list manifest (`#941`, parked in `#981`)**: in a `private` workspace, the machine owner's account root key (`usk`) signs the complete sharee list (`SignedShareManifest`, domain prefix `cadre-share-manifest:v1:`, canonical JSON with monotonic `version` and per-sharee `userId`, `role`, `upk`) and uploads it via `PUT /machines/{id}/share-manifest`. The daemon verifies the signature against its pinned owner root key, enforces monotonic `version` persistence (`share-manifest-versions.json`), refuses any sharee omitted from the manifest (omission revokes immediately on live `share.manifest` uplink events and triggers key rotation), verifies each sharee's device certificates strictly against the owner-signed `entry.upk`, and caps their effective role to the manifest's `role`.
  - **Relay-held keys (#980).** The E2E sealing below still runs in every workspace. A relay configured with a grant key (`CADRE_RELAY_GRANT_KEY`, off by default) is also a grantee of every machine in a *trusted* workspace: a daemon seals its scope keys to it only when its binding is `trusted` and the relay's offer names the workspace the binding was enrolled into, and `GET /machines/{id}/keys` re-seals them, per request and unstored, to any reader the relay's authorization admits. Clients accept a grant sealed by the key `GET /machines/{id}/relay-key` names (only when `allowRelayKey` is enabled for a trusted workspace), beside the machine-key pin and never as it. A withdrawn or replaced relay key rotates every scope key. **Archive keys too (owner decision 2026-10-26):** in a trusted workspace the archiver also wraps each epoch's session key to that relay grantee (`ArchiveKeyWrap` recipient `relay`, deposited only by the archive's owner and only when it opens under the relay's current key), and `GET /archives/{id}/contents` re-seals it, per request and unstored, to the caller's live devices — after the archive's whole admission (#1490's machine gate, then `CanRead`), so a stranger, a member the machine denies and a revoked member get the concealed `404` and nothing else. The relay wrap is not a recovery key and never satisfies the archiver's durability precondition, but it does serve an owner who lost their root (#649). A newly offered relay key is given each active archive's current epoch; a withdrawn or replaced one makes every active archive claim a fresh epoch. A `private` workspace, or a relay without `CADRE_RELAY_GRANT_KEY`, holds and serves no relay key or archive key. Design: `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md` (addendum 2026-10-27 for archives).
- **E2E encryption** — per-session symmetric keys; relay/TURN see only ciphertext (Happy model: tweetnacl, field-level encrypted metadata). QR/device-pairing for key exchange.
- **Session storage & transcript archival (Phase 6 / #169)** — a **two-axis storage model** configured per workspace via `PUT /workspaces/{id}/archive-settings`:
  - **Distributed (`archiveEnabled = false`, default):** session transcripts stay on each daemon's disk and are never uploaded to object storage (live session metadata such as titles, machine presence and workspace membership still reaches the relay, and a lost daemon means a lost session). Switching from relay back to distributed freezes existing archives read-only until deleted by their owner (`DELETE /archives/{sessionId}`) or expired by `archiveRetentionDays`.
  - **Relay · Raw (`archiveEnabled = true, archiveMode = "raw"`):** an explicit opt-in plaintext mode for teams that prioritize zero-key-ceremony durability. Chunks and projections carry per-object `encoding: "raw"` bound at registration and a per-chunk SHA-256 integrity digest verified on read/fork. Object storage enforces TLS in transit and optional server-side encryption at rest (`S3_SSE`); `GET /archives/{id}/contents` sets `Cache-Control: no-store`, caps raw presigned GET URLs (`CADRE_RELAY_ARCHIVE_RAW_URL_TTL_SECONDS`, default 60s), and records per-mint `ArchiveAuditEvent` rows. The UI requires explicit consent before enabling raw mode and marks raw/mixed archives visibly. Switching from `encrypted` back to `raw` is permanently refused (`409`); switching `raw -> encrypted` is non-retroactive (earlier chunks stay `raw`, new epochs seal `sealed`).
  - **Relay · Encrypted (`archiveEnabled = true, archiveMode = "encrypted"`):** a **deliberate, bounded carve-out** to the transient-relay rule: transcripts are durably retained in object storage as **ciphertext only** — the relay/store holds no key it can open — except, in a trusted workspace on a relay configured with a grant key, the relay's own wrap described under *Relay-held keys* above. Each session key is sealed to a **per-user recovery key** (no workspace-wide skeleton key), with self / guardian / org-threshold recovery. Without a relay grant key, zero-knowledge confidentiality w.r.t. the infrastructure is preserved and only retention changes. See `docs/superpowers/specs/2026-06-26-transcript-archival-design.md`.
  - **Local transcripts at rest (accepted gap, #169 §E):** vendor transcripts (`~/.claude`, `~/.codex`) and CADRE's local conversation vault (bounded to 512 MiB oldest-first) are stored as plaintext on the daemon's disk under the OS user's permissions. Encrypting CADRE's local copy would not protect the plaintext written by the vendor CLI itself.
  - **Persistent daemon identity & per-relay isolation (#166 / #169 §C):** each daemon stores a stable `daemonId` and machine name in `~/.cadre/daemon.json` (`0600`, atomic write-fsync-rename) and derives per-relay machine identities via `HKDF-SHA256(daemonId, relayUrl)` so distinct relays cannot correlate one host. `fence.rs` keeps `writerId` random per process boot so two concurrent daemons on the same host still fence each other.
  - **Key pinning & TOFU (#927 / #881):** clients authenticate archive unwrap senders (`grant` and `owner`, outside verified `#980` relay-resealed grants) and fork target machine public keys against the shared per-relay TOFU pin store (`localMachineKeyPins`) before opening or sealing session keys, and reject omitted or unexpected `machineId`. Daemons pin each workspace's `orgRecoveryPublicKey` on first observation (`org-recovery-pins.json`) and refuse silent key substitution.
- **AuthN** — public-key challenge/response for both humans and machines (Ory Hydra for OIDC at SaaS scale).
- **AuthZ** — per-machine and per-session capability grants; roles from §7.
  - **Deny wins; only the machine's owner edits its permissions (issue #139, decided 2026-10-26; #175, #176).** On a machine attached to a workspace, the workspace role is the *default* access (mapped through the machine's role grid), not a floor: an explicit per-machine `denied` share removes access for anybody but the machine's owner — the workspace's own owner and admins included — and a grid `none` for a role removes the access that role would have earned. Otherwise a person's access is the greater of what the grid gives their role and what they were granted by name (so a person-level grant still lifts someone whose role the grid sets to `none`). Registry events about a machine are addressed to exactly the people this admits (`machineAudience`), not to its workspace room. **The deny also covers that machine's archives** (#139, decided 2026-10-26): every `/archives` route — metadata read and status change, `/rotate-key` (which sends `session.rotate-key` to the machine), `/keywraps`, `/contents`, `/fork`, the chunk and projection writes, and the create — first requires `CanRead` of the role over the archive's workspace *and its producing machine*, and answers anybody that does not admit with the same `404` a missing archive gets, so a denied caller cannot learn the session was archived. Admission is necessary, not sufficient: the workspace rules (owner or `CanManage` to write, rotate or deposit wraps) apply after it unchanged. The producing machine is the archive row's `machineId`, else the live `Session` row's; an archive with neither — legacy rows written before `machineId` was recorded, whose session is gone — falls back to the workspace role, because there is no machine permission to apply. A create records the live `Session`'s machine and refuses one that names a different machine, so a later deny reaches the row; `/contents?grantMachineId=` consults no grants from a machine that denies the caller. Not hidden: the occupancy bit of the create's and the fork's globally unique session-id checks, and a timing difference between a denied hit and a miss, nothing is sent to any machine for it, and refusing would strand workspace org recovery of old archives (`findArchive` / `machineAdmits` in `services/api/internal/relay/archive_routes.go`; pinned by `archive_machine_deny_test.go`). The grid, the per-person grants and the sharing switch are writable by the machine's owner alone (`ownerOnly` in `services/api/internal/relay/machines.go`); a workspace manager (`CanManage`) administers the workspace and may rename the machine, but cannot change who may use it. The resolver is `services/api/internal/rolelattice`; `services/api/internal/relay/role_decisions_test.go` pins both rules.
- **Audit log** — every message, approval, and spawn attributed and recorded (append-only).
- **Per-session scoping** — optionally restrict an app-managed session's cwd / tool permissions at spawn.
- **Approval interception is best-effort — a vendor CLI that answers for itself asks nobody (reported where it can be read, not prevented).** CADRE does not implement permissions; it *intercepts* the vendor's request for one and routes it to humans per §7. **The class, stated so it outlives the current spelling of any one setting: a vendor CLI configured to answer for itself asks nobody, and CADRE cannot route a question that is never asked.** What CADRE controls is how it starts the CLI, and what it cannot control is stated per adapter:
  - **Claude, SDK path (`can_use_tool`) — the user's settings cannot open it; a managed policy can, and is reported.** CADRE starts `claude` with an **empty `settingSources`** (`settingSources: []` in `packages/claude-host/src/session.mjs`, which the vendor's Agent SDK passes to the CLI as `--setting-sources=`; fenced by `packages/claude-host/test/session.test.mjs`, and against a real `claude` by `test/live.test.mjs`'s ambient-`bypassPermissions` case — which needs **three** variables to run, not one: `CADRE_CLAUDE_PATH` for the binary, `CADRE_LIVE_SETTINGS_PROBE=1` because it writes into `CLAUDE_CONFIG_DIR`, and `CADRE_LIVE_TURN=1` because the mode is only resolved once a turn starts. `vendor-drift.yml` sets all three weekly; a hand run that sets only the first gets a **skip**, which is stated here because "runs by hand" would otherwise read as true), so `~/.claude/settings.json` and a project's `.claude/settings.json` never reach a CADRE session: a `"defaultMode": "bypassPermissions"` or `acceptEdits` there does not apply. (Measured against `claude 2.1.218` before that change: with `bypassPermissions` in the user's settings the CLI approved a `Write` itself and never sent `can_use_tool`. That is what the empty list closes. **The fence moved with the driver** on 2026-10-03 (#1182): it was the `Some(vec![])` default of `ClaudeOptions::setting_sources` in `crates/cadre-claude-sdk/src/options.rs`, and that crate is gone. The residual is unchanged and is stated below.) What can still open the gate: an empty `settingSources` does **not** disable endpoint-managed policy or server-managed settings — the vendor reads its **managed-policy** tier from disk whatever flags it is given, and loads server-managed settings when the session authenticates with an organization credential — so a policy-set mode or allow rule is excludable by no flag; and a binding's `cliArgs` may carry vendor flags that self-approve (`--permission-mode`, `--allowedTools`, `--dangerously-skip-permissions` are not reserved), which is the owner's choice — but **reported**: a spawn whose `cliArgs` carry one gets an error event in the session naming the flag, before its first turn (#893). The flag CADRE's own gate runs through, `--permission-prompt-tool`, *is* reserved, so `cliArgs` cannot route prompts to another handler; so is `--safe-mode`, which disables hooks and with them the `pty` gate. A resolved `auto` mode (the CLI's classifier approving) is reported like `bypassPermissions` and `acceptEdits`. When the CLI's *resolved mode* answers for itself (`bypassPermissions`, `acceptEdits`) — read off `system/init`, never off what was requested — the adapter emits an **error event into the session** naming the mode and saying CADRE cannot gate it (`gate_disabled_report` in `crates/cadre-adapter/src/claude_host/session.rs`; it was `Event::PermissionGateDisabled` in the deleted crate); it is reported, not refused, since a caller may have wanted it. **Per-tool allow rules from a managed policy are neither excluded nor reported**: a managed-policy `permissions.allow` self-approves those tools while the mode still reads `default` (an `--allowedTools` in `cliArgs` does the same, and is reported by the flag rather than by the mode). (CADRE's own *No approvals* mode is different: CADRE's gate answers, and the approvals control shows it.) **Anyone relying on SDK-path approval routing as a security control must still treat "the gate was open" as a possible state of a session, and read the session for that error.**
  - **Claude, PTY path (`PreToolUse` hook) — held, and held deliberately.** The spike measured `PermissionRequest` **not firing at all** under `bypassPermissions`, which is precisely why the gate is a `PreToolUse` command hook instead: that one fires unconditionally, carries `tool_use_id`, and honours `allow`/`deny` against `bypassPermissions` (`crates/cadre-adapter/src/pty/approval_hook.rs`). Its residual is different in kind — hook failure is fail-open, so the shim exits 2 (deny) on any error, and `--bare`, which suppresses hooks entirely, is refused as a caller-supplied arg (`packages/protocol/src/binding.ts`, `RESERVED_CLI_FLAGS`). Do not read the SDK-path residual onto this path, or the reverse.
  - **Codex — asks for what its sandbox does not allow.** Outside Full access, every thread is started, resumed and forked with `approvalPolicy: "on-request"` and `sandbox: "workspace-write"` (`crates/cadre-adapter/src/codex_app_server/adapter.rs`), so the user's `config.toml` can turn neither approvals nor the sandbox off; a configured `danger-full-access` no longer makes "Ask for approval" ask nothing (#1436). A command the sandbox allows runs without asking. The user's `[sandbox_workspace_write]` table (network access, extra writable roots) still applies, so it can mean fewer prompts, and CADRE does not detect or report that.
  - **History.** On 2026-08-16 (issue #100 A1) the repo owner accepted the open SDK-path case as document-only, when the user's settings still reached the CLI and nothing detected the result. Both premises have since changed — the empty setting sources closed the user tier, and the Rust adapter reports a resolved self-answering mode — which is why this entry no longer says "undetected" or that user settings can switch approvals off.
  - **The agent can answer its own prompts.** Separate from all of the above, and not an adapter property: see the local-socket entry below. Approval routing is a control against *remote collaborators acting through the relay*, whose identity the relay stamps; it is not a control against the supervised agent or other code running as this user.
- **The local daemon socket is a capability, not a boundary (#746, #868, #878).** `cadred` listens on `127.0.0.1` only, and a connection on it is treated as the machine's **owner**. Stated in full, because every item is reachable from one authenticated local connection: it may spawn agents (with any permission mode, including one that answers itself), open an **interactive shell**, **answer permission prompts and questions**, install plugins, read outside any project root, and **write anywhere under a root** — a registered project, a worktree, or the working directory of any session — and it can create a root. `project.add` refuses a file-system root, the home directory, any folder above it and the top-level system directories (`crates/cadre-daemon-support/src/projects/root_guard.rs`); that keeps a mistaken click or a confused client from registering one, but it is defence in depth, **not** a boundary: the shell and the agents already reach everything this user can, and a registered folder can later be replaced by a symlink. A **session's working directory** is a root too, and the same check applies to it (#893): a session started in one of those folders (including a mirrored one) keeps running but gets **no `fs.*` write root** — `cadred/src/fs.rs` leaves it out of the grant list — and the daemon logs why and posts a `status { phase: "fs_writes_disabled" }` notice into the session. Session roots were already the owner's alone (#877). What decides who may hold such a connection is two checks, and what they exclude is stated exactly so nobody reads more into them:
  - **An `Origin` allowlist at the WebSocket upgrade.** No `Origin` (every native client — the CLI, the Tauri shell's bridge), the Tauri webview's origin *on this platform* (`tauri://localhost` on macOS/Linux, `http(s)://tauri.localhost` on Windows — off Windows that host is just a name for loopback that any local web server could answer as), loopback `http` in debug builds only, and whatever `CADRE_ALLOWED_ORIGINS` names. Everything else is refused `403` before it holds a socket. This is what excludes **a web page the user visits**: browsers send the page's origin on a WebSocket upgrade and may let a page reach loopback; CADRE does not rely on browser local-network policy to stop it. **On Windows the entry is weaker than it looks** (#883): Chromium resolves `*.localhost` to loopback, so an ordinary browser can present `http://tauri.localhost` for a page served by anything listening on loopback. There, the token is the barrier.
  - **A per-boot capability token, required by default.** Minted into `daemon.lock` (`0600`), presented in `client.hello`, compared in constant time. **Until a connection has presented it, the daemon sends it nothing** — no broadcast, no subscription, no reply — except the answer to a single `daemon.info` (the adoption handshake), which does identify the daemon: its pid, version, machine id, relay bindings, active-session count and models — its boot nonce and its state and log paths are sent as the sentinel `(redacted before authentication)` until the token is presented (#995) — and the answer to a single `daemon.challenge` (below); a wrong token ends the connection, an unauthenticated one is dropped after 2 s even if it never reads, at most 32 may be unauthenticated at once (a 33rd evicts the *oldest* waiting one rather than being refused, which bounds what a flood of 64 MiB pre-auth frames can pin without letting idle sockets lock the owner's clients out), and every connection's outbound buffer is bounded (#868, #874, #893, `crates/cadre-transport/src/server.rs`). This is what excludes **another local user**, whose native client sends no `Origin`, from reading the daemon's traffic — transcripts, prompts, presence — as well as from driving it. The CLI reads the lock itself; the desktop webview is handed the token by the Tauri shell (`cadre_loopback_token`). Both hand it out only for `ws://127.0.0.1:<the lock's port>` — the one address the daemon binds; not for `localhost` or `[::1]`, because the IPv6 loopback port is a different socket another user could hold. `CADRE_REQUIRE_TOKEN=0` switches it off and is logged on every start, because it makes the socket readable and drivable by any local user again.
  - **Agent process isolation (`CADRE_SANDBOX=on`, #996 §1) vs. same-user processes.** On product launches, `cadre-process::sandbox` wraps agent children in an OS sandbox (Anthropic Sandbox Runtime on macOS/Linux; AppContainer + WFP + ConPTY on Windows) with `~/.cadre` and `~/.ssh` in `deny_read`, preventing sandboxed agents from reading `daemon.lock` or `accounts/`. Any *unsandboxed* process running as the same OS user (including an agent started with the explicit `CADRE_SANDBOX=off` diagnostic hatch) can still read `daemon.lock` (and on the PTY path holds `CADRE_APPROVAL_TOKEN`), so the token is not a defence against unsandboxed same-user code. A loopback connection's identity is whatever its `client.hello` claims, so an approval or message attributed to a local connection in the audit trail means **"a local token holder"**, not the person named; only relay-stamped identities (§7, Phase 3R) are attested. Approvals and answers from a local connection are therefore recorded as claimed (#893): `approval_resolved` and `question_answered` keep the claimed `name` and carry `origin: "local"`, which the GUI and CLI render as "<name> (local, unverified)" (localised in the GUI), and the decider handed to the agent carries the same suffix. That includes an automatic answer under a permissive mode set by a local connection. `user_id` is not relabelled, because role checks and leases key on it. Message attribution (`user_message`) is not relabelled yet.
  - **Key custody (`#996 §2`) and rung-4 account reset (`#996 §4`).** Account secrets (`secretKey`, `usk`, `recoverySecretKey`, `refreshToken`) are stored through `cadred::credential_vault` (macOS Keychain, Linux Secret Service, Windows CurrentUser DPAPI) by default, with transparent fallback to `0600` / Windows ACL JSON on headless hosts (`CADRE_CREDENTIAL_VAULT=auto|keychain|file`; see [docs/state-directory.md](./docs/state-directory.md)). Hardware-backed non-exportable keys (TPM 2.0 / Secure Enclave) remain the next custody tier above software vaults. When no copy of the account's root key survives (Case C), `POST /auth/recovery/reset` (`cadre account reset --confirm-reset` / Settings → Account → **Reset recovery identity**) mints a fresh root, revokes all other devices, de-registers machines, bumps the user epoch, and tombstones unopenable archives via `api.resource_tombstone` (`reason = "root_key_lost"`, `"encrypted with a key that no longer exists"`); see [docs/runbooks/account-recovery.md](./docs/runbooks/account-recovery.md).
  - **A compromised desktop webview is a local token holder, and holds this user's CADRE secrets.** The webview has no filesystem permission (`capabilities/default.json`), but it is handed the loopback token, and it is the relay client: `cadre_accounts_list` returns every account record in full — signing `secretKey`, `usk`, `recoverySecretKey`, `refreshToken` — because the page authenticates to the relay and decrypts archives itself. The recovery-key *export* never routes the key through the page (#755, #649), but the key is already there. What the webview's missing file permissions buy is that a compromised page cannot read the rest of the home directory *directly*; through the daemon it has everything an owner has, constrained by `cadre-fs`'s root and evidence-based file grants (#996 §3).
  - **The daemon proves itself before a client sends the token** (#883 S20, #995 §1). Every local client — the CLI, the webview (`@cadre/transport`'s `TransportClient`) and the Godot bridge — opens with `daemon.challenge { nonce }` and sends the token only once the listener answers with `HMAC-SHA256(token, "cadre-daemon-identity:v1:<port>:<nonce>")`, checked against the token it read and the port it dialled; the transport answers it before authentication, and answering authenticates nothing. So a stale `daemon.lock` left by a crashed daemon no longer hands its token to whatever listens on that port next. The pre-0.3.0 boot-nonce fallback was removed with the `0.3.0` floor raise (`#995`). Design: `docs/superpowers/specs/2026-10-26-daemon-identity-and-key-binding-proofs.md`. Likewise the Godot Play remote-debug listener checks the peer process against the Godot child pid (`crates/cadred/src/godot_play/runtime.rs`, `#995 §1`).
  - **The relay-served browser build is deliberately not on this path.** A page cannot read `daemon.lock` and the token is not something to hand one, so the web build reaches machines — including this one — through the relay only. If it ever needs a local daemon directly, that needs a pairing flow of its own, not an entry on the allowlist.
- **OS isolation (optional, Linux)** — map collaborators to real OS accounts + file ACLs (clay precedent via setfacl).

## 11. Phased Build Plan

| Phase | Goal | Borrows from |
| --- | --- | --- |
| 0. Foundation ✅ | Self-host cadre-relay (auth, machine registry, E2E forwarding, relay-wide presence). | Happy server |
| 1a. Engine + CLI | cadred + adapter + @cadre/protocol + local WebSocket + minimal cadre CLI (spawn, stream, send, approve). The real de-risking milestone — proves programmatic agent control end-to-end. | clay (adapter), Agent SDK |
| 1b. Desktop GUI | Tauri 2 client as a second consumer of the identical protocol (machine/session list, live transcript, send, approve). | (build) |
| 2. Read-only mirror ✅ | Tail human-started session transcripts (Claude + Codex) + show read-only in client; take-over resumes a mirror into a writable app-managed session. (PTY mirror deferred.) | VibeTunnel |
| 3. Multi-human | Presence, attributed shared-queue send, turn-lock, approval routing (+ HumanLayer async fallback). Decomposed into subsystems **3a** identity+presence+attribution, **3b** turn-lock, **3c** multi-viewer approval+audit, **3d** roles, **3e** async fallback — see `docs/superpowers/specs/2026-06-09-phase3-multihuman-overview.md`. | clay (co-presence), HumanLayer |
| 4. P2P transport ✅ | Session frames ride WebRTC data channels (mycelium dropped after the spike); relay demoted to signaling + TURN issuance for the data path; socket.io frame forwarding retained as the reliability floor. | (build) |
| 5. Multi-machine fan-out ✅ | Many cadred daemons advertise capabilities; client lists/opens sessions across machines (daemon↔daemon links deferred — not needed for client fan-out). | Multica (routing), Orca (fleet UX) |
| 6. Hardening / SaaS prep | Audit log, role enforcement, multi-tenant readiness, OIDC, opt-in **encrypted transcript archival** (DR + offline history + fork-resume; `docs/superpowers/specs/2026-06-26-transcript-archival-design.md`). | Happy (E2E), Ory Hydra |

**Progress:** Phase **1a is done** — `@cadre/protocol`, `@cadre/adapter` (Claude Agent SDK + Codex app-server; a third driver on `@openai/codex-sdk` shipped then and was **retired** — it was never the default and never ported to `crates/`), `cadred`, `@cadre/transport` (local WebSocket), and the `cadre` CLI (`up` + `spawn`), with an end-to-end test proving the full loop. We deliberately built the engine before Phase 0 (relay), since the local-WebSocket transport lets the engine run standalone; the relay lands when the multi-machine/multi-human story (Phases 3/5) needs it.

Phase **1b is done** — the `@cadre/client` Tauri 2 + React GUI is a second consumer of the same protocol/transport (session list, live transcript, attributed send, inline permission approval), backed by minimal engine additions: `session.list`/`session.attach` commands, `session.list.result`/`session.lifecycle` events + `SessionSummary`, a per-request reply channel on the transport (`ReplyContext`) with a browser-safe `@cadre/transport/client` entry, and a bounded per-session replay buffer in `cadred`. A GUI-layer end-to-end test drives the full spawn → lifecycle → attach/replay → input → approve loop against a real in-process daemon. The Tauri Rust shell is present but compiled separately (needs the Rust toolchain). Automatic reconnect is a tracked follow-up (see the Phase 1b design spec); manual reconnect works today.

Phase **2 is done** — read-only mirroring of human-started sessions plus take-over, for **both** Claude and Codex. `MirrorDiscovery` (in `cadred`) scans per-vendor `sources` (Claude `~/.claude/projects`, Codex `~/.codex/sessions`), and read-only tail adapters (`ClaudeTailAdapter`/`CodexTailAdapter`, reusing a shared `FileTailer`) stream normalized transcript events through the existing `Session` pipeline as `class: "human-started"` sessions; writes are rejected. `SessionSummary` gained a `class` field; the client disables the composer and shows a read-only badge. **Take-over** (`session.takeover`) resumes a mirror into a writable app-managed session — Claude forks via the SDK (`resume`+`forkSession`+pinned `sessionId`), Codex resumes the same thread via the app-server's `thread/resume`. A **claimed-id** mechanism (`SessionManager.isClaimed`, fed by each app-managed session's pinned id / surfaced `vendorSessionId`) stops discovery from re-mirroring cadred's own sessions. See the three Phase 2 specs/plans under `docs/superpowers/`. Deferred: PTY mirror; take-over failure correlation; the Codex same-thread take-over race (mitigated by the idle-terminal convention). The local WebSocket transport carries this; presence/turn-locks (§7/§8) remain Phase 3.

Phase **0a is done** — the relay core. `cadre-relay` provides keypair challenge/response auth with short-lived JWTs, invite/pairing enrollment (admin-gated user invites, `cadre pair` for machines), and a machine & session registry (Fastify REST + socket.io live events, Postgres/Prisma; session metadata stored as opaque encrypted blobs). `cadred` gained a `RelayUplink` (outbound-only socket that advertises session lifecycle to the relay), and `deploy/` ships a docker-compose self-host stack (relay, postgres, redis, coturn idle until Phase 4). Unit-tested per module plus a `CADRE_LIVE_RELAY=1` live integration test against real Postgres. See `docs/superpowers/specs/2026-06-10-phase0-relay-overview.md`.

Phase **0b is done** — E2E ciphertext forwarding over the relay. `@cadre/crypto` centralizes the browser-safe NaCl helpers; `relay.frame` envelopes carry only ciphertext plus routing metadata; boxed key grants distribute machine/session scope keys; `RelayForwarder` bridges cadred sessions to the relay; `RelayTransportClient` gives the CLI and desktop a relay-mode transport (`cadre login`, `cadre spawn --machine`, and the GUI machine picker). An in-process full-path test proves the spawn → input → event round-trip while the relay sees only ciphertext. See `docs/superpowers/specs/2026-06-10-phase0b-e2e-forwarding-design.md`.

Phase **0c is done** — relay-wide presence, completing Phase 0. The relay is now the presence merge authority: a `PresenceTracker` (in-memory for single-node, Redis-backed behind `REDIS_URL` for multi-node) counts per-session relay viewers (`verified: true`, multi-tab deduped) and merges daemon-local 3a snapshots (`verified: false`); `session.join`/`leave`/disconnect emit a merged plaintext `presence` event to both the `session:<id>` room and the owning machine's `uplink:<id>` room. The daemon uplinks its local viewers as `uplink.presence` deltas (loop-guarded via the `verified` field — relay-merged lists never echo back up) and rebroadcasts inbound relay presence to local clients; user online/offline broadcast as `registry.user.*` events, and `GET /users` reports online flags. The socket.io Redis adapter fans rooms + presence across relay nodes. Presence and registry events stay plaintext (routing metadata, like session status) — session content remains inside 0b's encrypted frames. Unit + in-process integration tests, plus a `CADRE_LIVE_RELAY=1` + `REDIS_URL` live test against real Redis. See `docs/superpowers/specs/2026-06-10-phase0c-relay-presence-design.md`.

Phase **3R is done** — machine sharing: multi-human over relay. An owner shares their machine with another enrolled user at a role (`cadre share <machineId> <userId> [--role observer]`, backed by a `Share` table and owner-only REST); the sharee gets the full 3a–3e experience remotely. The relay **stamps the authenticated `senderUserId`** onto every client→machine `relay.frame` (overwriting anything client-set — spoof-proof by construction), the daemon demuxes per user (`relay:<machineId>:<userId>` reply contexts) and addresses replies with `targetUserId`, which the relay routes to the `user:<id>` room — fixing the 0b reply fan-out. Key grants generalized to multi-grantee (owner + sharees, synced at connect and pushed live via a `share` uplink event); room auth and `GET /machines/:id/keys` widened from owner-only to owner-or-sharee; share roles feed the manager's machine-level default-role map beneath 3d's per-session grants, making observer read-only **enforceable** against relay-verified identity (a role downgrade via re-share applies live). Trust posture per the spec §7: the relay's stamp and sharee keys are relay-asserted (frame signatures / per-user keys with rotation are the Phase 6 hardening path); shares are irrevocable this phase. A two-user in-process e2e (real `SessionManager`) proves verified presence, relay-verified attribution, targeted replies, and observer enforcement. See `docs/superpowers/specs/2026-06-11-phase3r-machine-sharing-design.md`. **GUI surface (2026-06-12):** the desktop machine picker gained a per-machine share panel (list/upsert shares at a role; non-owners get the relay's uniform not-owner answer) — `2026-06-12-phase3r-gui-design.md`.

Phase **4 is done** — the P2P transport, in three sub-phases (specs under `docs/superpowers/specs/2026-06-12-phase4*`). **4a** gave the relay the control surface: pair-scoped `signal` forwarding (stamped/targeted exactly like `frame`), `GET /ice-servers` issuing STUN + ephemeral HMAC TURN credentials, and an activated coturn in `deploy/`. **4b** put `relay.frame` envelopes on a WebRTC `RTCDataChannel`: a browser-safe `WebRTCDataPath` orchestrates offer/answer/ICE over injected peer factories (`node-datachannel` on Node via the `@cadre/transport/webrtc-node` subpath — a missing native binding degrades to the floor; native `RTCPeerConnection` in the webview), `RelayTransportClient` offers, `RelayForwarder` answers per relay-verified user, and **identity on the channel is the signaling-time relay stamp** — the daemon binds each channel to the stamped sender and ignores in-frame sender claims, preserving 3R's spoof-proof attribution without the relay on the data path. **4c** added the supervisor (fresh `peerId` per attempt, exponential backoff, immediate retry on relay reconnect — an open channel deliberately survives relay blips), the relay-only IP-privacy mode (client flag/setting + machine-wide `CADRE_RELAY_ONLY`), and active-path/candidate-pair telemetry on both ends. Data-path preference order: **direct WebRTC → TURN WebRTC → socket.io floor**; client→daemon commands and targeted replies ride an open channel, broadcasts (presence, lifecycle, live session events) stay on the socket scope rooms so multi-viewer fan-out and floor viewers remain correct — moving broadcast fan-out onto per-user channels is Phase 5/6 territory. CI proves the loopback round-trip with real `node-datachannel` peers and a full-path e2e (real relay signaling; post-open round-trip with zero relay frame traffic).

Phase **5 is done** — multi-machine fan-out, in three sub-phases (specs under `docs/superpowers/specs/2026-06-14-phase5*`). The relay + daemon were already fan-out-ready since Phase 0a (cross-machine registry, multi-grantee key grants), so Phase 5 is overwhelmingly a client change. **5a** adds capability advertisement: `MachineInfo`/`UplinkHello` carry `capabilities: Vendor[]` (the vendors a daemon can spawn, from `AdapterRegistry.availableVendors()`); the daemon reports them in `uplink.hello`; the relay keeps a shared in-memory `machineId→vendors` map (sibling to `online`), surfaces it in `GET /machines` + `registry.machine.online`, and re-broadcasts online after hello (not persisted — re-sent on every connect). The same three messages (plus `daemon.info.result` for the local case) also carry **`pathStyle`** — `windows` or `posix`, how that machine spells its paths — because a client that guessed it from its own OS could not open a single file on a machine of the other kind (#33); it is optional, and a machine that does not report one is answered from the path's own shape (a drive letter is evidence a POSIX absolute path cannot carry), never from the reader's platform. **5b** is the core: `MultiMachineTransport` (`@cadre/transport`) pools one `RelayTransportClient` per machine — reusing each pooled client's E2E crypto / WebRTC / 3R attribution unchanged — and routes commands by machine (`session.spawn` by `machineId`, `session.*` by the session's owning machine, `client.hello`/`session.list` broadcast) while merging every machine's event stream; the GUI store merges `session.list.result` across machines (keyed by `sessionId`, with `machineId` on the summary) instead of replacing; the controller's `connectRelayFanout` reconciles the pool against the registry's machine roster; spawn targets a chosen machine via a capability-filtered machine+vendor picker; sessions show their owning machine. **5c** gives the CLI parity: `cadre ps` (fan-out roster across all accessible machines) and `cadre attach <sessionId>` (resolve the owning machine via REST, attach to the existing session), with `runSession` generalized from spawn-only to a discriminated spawn|attach start. A two-machine e2e proves merged rosters, per-machine command routing and machine removal against the **real relay binary** — two `RelayForwarder`s under different machine identities, one client driving a `MultiMachineTransport` (`crates/cadre-forwarder/tests/live_relay.rs`, `CADRE_GO_RELAY_BIN`). It reads attribution from the pool, never from a summary's own `machineId` (#177), and pins the *sending* side as well as the receiving one: the relay refuses a session-scoped frame from a client outside that room, so a pool that broadcast instead of routing would still leave the wrong daemon empty-handed and pass a receive-only assertion. Until 2026-08-17 this sentence described a test that did not exist: the plan specified it as `packages/cli/src/multi-machine.e2e.test.ts`, which went with the TypeScript CLI, and every remaining "multi-machine" test simulated N machines in one process. **daemon↔daemon links are deliberately deferred** (DESIGN scopes them "if needed"): the relay already brokers client↔each-daemon, so client fan-out covers list/open across machines; revisit only if a daemon-orchestration feature appears.

**Tracked follow-ups / known gaps:**

- **A self-answering vendor CLI routes no approvals (accepted; reported on the SDK path)** — §10. Phase 3c approval routing and the §7 multi-human model do not apply to a session whose CLI answers its own tool calls. The user's own settings can no longer cause that — CADRE starts Claude with an empty `--setting-sources` and Codex with `approvalPolicy: "on-request"` — but a Claude **managed policy**, self-approving vendor flags in a binding's `cliArgs`, or a permissive Codex `[sandbox_workspace_write]` table still can. On the Claude SDK path a self-answering *mode* is read off `system/init` and reported as an error event in the session, and so is a self-approving flag in `cliArgs`; managed-policy allow rules and the Codex sandbox settings are not detected (#893). Listed here so it is read as a known state of the system rather than rediscovered as a surprise. Separately, the supervised agent can answer its own prompts over the local socket (§10), which no adapter setting affects.

- ~~**Codex app-server adapter** — the interactive approval round-trip is not yet live-verified with a real tool invocation.~~ **Resolved (2026-06-12):** live-validated against `codex-cli` 0.133 with a real tool-using turn (opt-in `CADRE_LIVE_ADAPTER=codex-app-server` test: a write command under a read-only sandbox forces escalation → `item/commandExecution/requestApproval` → allow → the command actually executes → the turn completes). The validation **caught a real bug** — the v2 `item/*/requestApproval` requests reject the legacy `{ decision: "approved" }` reply (`unknown variant`, expects `accept`/`acceptForSession`/`decline`/`cancel`), so an "approved" reply was silently treated as a rejection. `respondPermission` now speaks both dialects (legacy `execCommandApproval`/`applyPatchApproval` keep `approved`/`denied`); the live test builds a strict throwaway `CODEX_HOME` so a developer's permissive `~/.codex/config.toml` can't skip the round-trip.
- **Tauri dev port** — `1420` collides with a Windows excluded port range on some machines, so the dev port is `3000`.
- ~~**Automatic reconnect** — tracked (above); manual reconnect works today.~~ **Done (Phase 4c):** the relay socket auto-reconnects (rooms re-joined, grants re-fetched — now test-covered) and the WebRTC data path re-establishes itself with backoff; an open channel survives relay blips.
- **IPv6 opportunistic validation** — left tracked (environmental): needs a real two-network v6 setup; the 4c candidate-pair logging makes the eventual check a log read.
- **NAT-classification telemetry** — left tracked (nice-to-have diagnostic): the 4c selected-pair + active-path logging already answers the operational question ("why is this peer on relay?").
- **TURN over TCP/TLS:443** — served by the opt-in `deploy/docker-compose.turn-tls.yml` (#748): an SNI edge shares :443 between caddy and coturn's TLS listener, with caddy issuing and renewing the TURN name's certificate. The routing and the certificate path are exercised by the deploy drill; a TURN allocation from a real UDP-blocked network, and `webrtc-rs` using a `turns:` URL, are still unvalidated (`deploy/README.md`, "TURN over TLS on 443").
- **Per-machine relay sockets (Phase 5 scaling)** — `MultiMachineTransport` opens one relay socket per accessible online machine (plus the registry socket). Fine for v1 fleet sizes; single-socket multiplexing across machines is the Phase 6 scaling optimization. Recorded as a deliberate cost, not an oversight (see `2026-06-14-phase5-multimachine-overview.md` §2).
- **daemon↔daemon links (Phase 5, deferred)** — not built: the relay brokers client↔each-daemon, so client fan-out covers list/open across machines. Revisit only if a daemon-orchestration use case (one daemon spawning work on peers) appears.

## 12. Tech Stack Summary

**Language posture.** Rust supplies the daemon and CLI, Go supplies the API, relay and plugin
registry, and TypeScript supplies the front ends. The Claude Agent SDK runs in a supervised Node
host. The §8 message schema is authored in Zod (`packages/protocol`) and emits the JSON Schema
used to generate the Go and Rust types.

The desktop bundles the Rust `cadre` binary as a sidecar. See §4.1 and §4.5 for its entry points
and [the repository layout](./CONTRIBUTING.md#repository-layout) for the packages it ships with.

**Four TypeScript packages are permanent, not transitional.** `@cadre/protocol`, `@cadre/transport` and `@cadre/crypto` are the *client* half of the wire, and the client also runs in a plain browser where no Rust process exists in the page. `@cadre/adapter` is permanent for the same reason from the other direction: an archive is end-to-end encrypted, so no server can normalize it, and `packages/client/src/crypto/archive-reader.ts` decrypts one **in the page** with the viewer's own key and has to render it. What is left there is the rendering — `normalizeClaudeTranscript` and `normalizeCodexRollout` plus the shared mirror helpers they need (and `normalizeClaude`, which is the *Agent SDK* normalizer, not an archive one). The drivers that *launched* Claude and Codex went to `crates/cadre-adapter` (#200). A completed Rust daemon retires none of the four. Anyone "finishing the port" by deleting them breaks browser mode.

This posture has been revised twice. The original was TS-first everywhere, with a note that the relay might "graduate" to Elixir/Phoenix if presence-at-scale became a bottleneck. It did not graduate for that reason: the move to Go was a rewrite for its own sake — one binary to deploy, no Prisma, no node_modules on the connection path — and presence was never the pressure. The 2026-08-16 revision then recorded "TS on the client side, Go on the server side" and scoped Rust to the Tauri shell plus an optional P2P sidecar; `crates/` superseded that within the day. The 2026-08-06 evaluation that returned a no-go on the Rust engine port is a record of the reasoning, not of the outcome.

| Layer | Choice | Rationale |
| --- | --- | --- |
| Daemon (cadred) | **Rust** (`crates/cadred`) | The engine is a native binary. Managed Claude Code sessions and Node-based plugins also need Node.js 22 or newer. |
| CLI (cadre) | **Rust** (`crates/cadre-cli`); the TypeScript / Node original is deleted | One binary is both the CLI and the daemon, and the desktop app bundles it as a sidecar |
| Adapter | Claude Agent SDK + Codex app-server, normalized | clay's YOKE pattern; cleaner than CLI-wrapping. The Claude half runs through the vendor's own SDK in a supervised Node host (`packages/claude-host`); the hand-written Rust control-protocol driver it replaced was deleted 2026-10-03 |
| Read-only mirror | Rust — `notify` (tail JSONL) + `portable-pty` (PTY) | Lives in the daemon. Was chokidar + node-pty; `notify` replaced two different TypeScript watchers, not one (`crates/cadre-daemon-support/Cargo.toml:12-19`) |
| API (cadre-api) | **Go** + Postgres (goose) + Redis | Identity, accounts, org model. Owns the schema and the signing key |
| Relay (cadre-relay) | **Go** + `coder/websocket` + Postgres + Redis | Connection plane only. Was Node + Fastify + socket.io + Prisma until 2026-08-16 |
| Registry (cadre-registry) | **Go** + Postgres + S3-compatible storage | Plugin catalog, publishing and downloads |
| Browser sign-in pages | React + vite, served as static files | `/login`, `/register`, `/verify`, `/device`. Imports nothing; same-origin fetch |
| Multi-human logic | Presence in the Go relay, ordering in the daemon, UI in TS | Daemon = single source of truth; no CRDT needed |
| P2P | WebRTC (`crates/cadre-webrtc` in-process on daemon; webview RTCPeerConnection on client) + STUN/TURN | Decided by P2P spike (2026-06-10): browser interop proven on both node-datachannel and webrtc-rs. node-datachannel won then on integration cost and shipped in the Node daemon; the `webrtc-rs` fallback stopped being a fallback when that daemon was retired, and `crates/cadre-webrtc` is now the data path — in-process there too. mycelium dropped (no browser mesh join) |
| Client | React + TypeScript in Tauri 2 (desktop), the same build as a web PWA, and Capacitor 8 (iOS / Android, §4.4) | TS-first; lighter than Electron; one UI codebase on every target; free WebRTC in the webview |
| Crypto | tweetnacl (E2E), public-key auth, optional Ory Hydra (OIDC, SaaS) | Happy-proven, auditable |
| Approvals | In-app + optional HumanLayer ContactChannels | Sync + async human-in-the-loop |
| Shared | @cadre/protocol — Zod schemas for §8, emitting a JSON Schema artifact; Go and Rust types generated from it | One source of truth across daemon/relay/client. Zod is the authoring format; `crates/cadre-protocol` never reads the TypeScript |

Prior-art stack note: the comparable products are overwhelmingly TS (Orca 97%, Happy 95%, clay, Multica frontend) — which validated TS-first for the front end, and survived contact with neither the server side nor the machine side. Client frameworks diverge though: Orca→Electron, Happy→React Native/Expo, clay→PWA, VibeTunnel/Omnara→native Swift. CADRE's Tauri choice is a deliberate divergence (lighter); its phone app is Capacitor rather than Tauri mobile (§4.4). Go appears only in infra-flavored backends (Multica, ACP) — which, in hindsight, is the category CADRE's server side turned out to be; Rust only in transport (mycelium), which undersold it: the distribution argument for a dependency-free daemon binary, not the transport argument, is what moved CADRE's machine side to Rust.

## 13. Open Questions / Risks

- ~~**P2P transport choice** — WebRTC (Node lib maturity) vs. mycelium overlay (extra dep, browser story). Decide in Phase 4. Biggest technical risk.~~ **Resolved (2026-06-10):** WebRTC via node-datachannel, in-process (§5); webrtc-rs validated as fallback; mycelium dropped. Spike evidence: `docs/superpowers/specs/2026-06-10-p2p-spike-findings.md`. ~~**Successor risk: NAT/STUN traversal** — the spike ran loopback-only; ICE across real NATs (and TURN fallback) is unvalidated. Next spike.~~ **Resolved (2026-06-10):** validated across two real NATs — direct STUN failed on carrier CGNAT (explained), forced TURN carried the real round-trip; §9 model holds with TURN as a primary path. Spike evidence: `docs/superpowers/specs/2026-06-10-nat-traversal-spike-findings.md`. Residual item (non-blocking): TURN-over-TCP/TLS:443 for UDP-blocked networks is configured (commented coturn stanza, Phase 4a) but untested. **Phase 4 shipped (2026-06-12):** WebRTC data path + TURN provisioning + socket floor — see §5/§9/§11.
- **Concurrency model UX** — shared-queue vs. turn-lock; needs user testing with real pairs.
- **Human-started injection demand** — confirm read-only is acceptable, or whether a "resume into app-managed" upgrade flow is mandatory for v1.
- **Codex app-server protocol stability** — verify it exposes the streaming input/output we need on par with the Claude SDK.
- **Key management UX** — pairing across many machines + many humans without becoming painful.
- ~~**P2P IP exposure between collaborators** — a direct peer link reveals each peer's IP to the other (why Signal relays calls from non-contacts by default). Multi-human sessions may need a "relay-only" privacy mode when collaborators aren't mutually trusted; decide in Phase 3/4 (§7, §10). Raised by the NAT spike findings (2026-06-10).~~ **Resolved (2026-06-12, Phase 4c):** relay-only mode — `cadre spawn --relay-only`, a desktop setting, or machine-wide `CADRE_RELAY_ONLY` set `iceTransportPolicy: "relay"` so only TURN candidates are gathered; documented as the mode for untrusted multi-human sessions, default off.
- **Relay-as-SPOF** — even as signaling-only, relay downtime blocks new connections; plan HA before SaaS.
- **Differentiation vs. Orca** — Orca is the closest existing tool; CADRE's edge is live multi-human + P2P. Validate that gap is real and valued.

## Appendix A — Sources studied

- **stablyai/orca** — github.com/stablyai/orca (MIT) — closest prior art (fleet IDE, desktop+mobile, run any agent, SSH remote)
- **clay** — github.com/chadbyte/clay (MIT) — live multi-human + YOKE adapter
- **Happy** — github.com/slopus/happy, github.com/slopus/happy-server (MIT) — E2E relay
- **Multica** — github.com/multica-ai/multica (Apache-2.0) — multi-machine routing
- **HumanLayer ACP** — github.com/humanlayer/agentcontrolplane (Apache-2.0) — async approvals (different paradigm)
- **threefoldtech/mycelium** — github.com/threefoldtech/mycelium — encrypted P2P overlay (transport candidate)
- **VibeTunnel** — github.com/amantus-ai/vibetunnel — PTY mirroring
- **Omnara** — github.com/omnara-ai/omnara — local-first, cloud migration
- **Anthropic Remote Control** — code.claude.com/docs/en/remote-control
- **Ory Hydra** — github.com/ory/hydra — OIDC auth (SaaS option)

## Appendix B — Naming & Trademark Notes

### Naming

- **CADRE = CADRE · Agents · Daemons · Remote Engineers** (recursive acronym; the leading C expands to the name itself, GNU-style).
- Pronunciation: KAH-druh (the English word "cadre" — a coordinated core team).
- The three letters A / D / R+E map to Agents, Daemons, Remote Engineers — the multi-agent, multi-machine, and multi-human dimensions.
- Suggested handles: CLI cadre (e.g. `cadre up`, `cadre attach`), per-machine daemon cadred, relay service cadre-relay.
- Avoid the name "Agent Control Plane" / "ACP": that is taken by humanlayer/agentcontrolplane (a Kubernetes operator). CADRE was chosen partly to sidestep that collision (see §2).
- Before public launch: confirm GitHub org, npm scope cadre, and a .dev domain are obtainable (name-collision was verified against products/projects; handle availability was not).

### Trademark / legal (not legal advice — consult a trademark attorney before launch)

- The official expansion is self-referential: the leading C expands to CADRE itself (GNU-style). This uses no third-party trademark and is the only expansion that should appear in the name, logo, trademark filing, or marketing.
- The "C could nod to Claude / Codex" reading is a clever mnemonic but must stay informal folklore (README trivia at most). "Claude"/"Claude Code" are trademarks of Anthropic; "Codex" is a trademark of OpenAI. Putting either inside the product's name/identity risks implying affiliation or endorsement.
- Compatibility may be stated descriptively (nominative fair use): e.g. "CADRE works with Claude Code and Codex" — provided we (1) use the marks only as needed, (2) never use their logos or make their names more prominent than CADRE, and (3) include a disclaimer:

  > Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.

- Run a trademark search and attorney review before incorporating or launching.
