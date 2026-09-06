# Open-box setup — Design Spec

**Date:** 2026-09-06
**Status:** Approved (design)
**Scope:** Make a fresh local-mode install usable without a terminal and without prose
instructions. Four changes, all in `@cadre/client`: the daemon starts itself, the local workspace
gets a home page that carries setup state, the sidebar goes quiet while the engine is down, and the
local machine always has a row so its settings are reachable.
**Components touched:** `desktop` only. No `protocol`, `cadred`, `relay` or `cli` change.
**Companion:** the vendor auth *probe* (§8) is deliberately a second spec and a second PR.

---

## 1. What the open box looks like today

Two states, both captured from the scenario harness on 2026-09-06.

**Nothing running** (`local-daemon-unreachable`). A panel headed **"No daemon reachable"**, a URL,
and the instruction *"Start one in a terminal: `cadre up`"* — beside a sidebar offering Search,
Plugin Store, Settings and Members, none of which can do anything without that daemon. On the
desktop build a `Start` button is added beside `Retry` by `DaemonActions`, so the state is
recoverable; it is still headed as a failure and still explains itself by naming a shell command.

**Daemon up, nothing else** (`connected-empty`). The chat list reads *"No projects yet. Open the
project menu at the top of the sidebar and choose 'Add project…'."* — prose pointing at a menu —
and the entire editor area is VS Code's empty-group watermark. **Nothing in the window is a button
that advances the user.** Whether Claude or Codex is installed, and whether either can
authenticate, is not asked until a spawn fails.

And a third thing, which is what started this: **machine settings is unreachable in local mode.**
The only route in is the machine name in the chat list (`MachineSection.tsx:293`), the chat list
only draws a machine row for a machine that has sessions, and a fresh install has none.

## 2. The principle

> When nothing is set up, the user can only click one thing, so they never get lost.

Read as a rule about *enabled* controls rather than about visible ones: a step that is not yet
reachable is shown, greyed, with its state named — because hiding it makes the checklist a
surprise, and enabling it makes the window a maze.

## 3. Decisions

| # | Decision |
|---|----------|
| **D1** | **The app starts the daemon at boot**, once per app run, when nothing is listening. It shows that it is doing so. A start that fails falls through to today's panel with the engine's own words and is never retried automatically. |
| **D2** | **No supervisor**, unchanged. `useLocalDaemon`'s header rule stands: a daemon that dies while the app is open is *reported*, not restarted. D1 is a boot action, not a watchdog. |
| **D3** | **The local workspace gets a home page**, shown in the editor area whenever a local context has no session open — not only during setup. It carries the setup checklist while steps are outstanding and becomes a navigation hub once they pass. |
| **D4** | **The home page is a `WorkspacePageHost` route**, not a workbench editor input and not a new overlay. That host already is "an overlay over the editor area", already closes when a session becomes active, and already hosts the machine settings pages the hub links to. |
| **D5** | **Exactly one enabled action**: the first outstanding step. Steps behind it are inert rows stating what they are waiting for. |
| **D6** | **The sidebar's workspace nav is disabled while the engine is not running.** Search, Plugin Store, workspace Settings and Members all need a connection, so every one of them is a dead end in that state. The bottom-left app-settings gear stays live — it is where the daemon URL is edited, which is the one thing a failed start needs. |
| **D7** | **The local machine always has a chat-list row** once connected, sessions or not. That restores the existing route into machine settings rather than inventing a second one. |
| **D8** | **Nothing new goes on the wire.** Every fact the checklist reads is already published: daemon liveness from `cadre daemon status`, per-vendor launchability from `daemon.info.result`'s `capabilities` / `unavailable`, credential configuration from `machine.providers.read`'s `reference`, and folders from `project.list.result`. |
| **D9** | **Local only.** A relay workspace keeps today's empty editor. Every step here is about the box the user is sitting at; on a relay workspace the machine may be somebody else's and none of the buttons would be theirs to press. |
| **D10** | **"Ready" is not "verified" in this spec.** The agent step reports what configuration says. Proving a vendor can actually complete a turn is §8, deliberately deferred. The copy says which of the two it means. |

## 4. The home page

A new workspace route, `{ page: "home" }`, rendered by `WorkspacePageHost` like the other five.

### 4.1 When it opens

Opened by `AppShell` when **all** of these hold, and closed by the host's existing rules:

- the active context's `kind === "local"`;
- `activeSessionId === undefined` **and** `activeDraftMachineId === undefined`;
- no other workspace page is open.

The draft clause is not a refinement, it is a defect fix: **a new chat is not a session.** `+` opens
a draft tab under a synthetic id and leaves `activeSessionId` alone, so a condition reading only the
session left this overlay sitting on top of the composer the reader had just opened.
`spawn-mode.spec.ts` does exactly that and then types into it, which is how it was caught.

The last clause is what keeps it from fighting the user: opening Search with no session must show
Search, not bounce back to home. When Search is dismissed, home returns — which is the intended
behaviour, because home *is* the empty editor for a local workspace.

Departure has two halves. The host's "close when the active session changes to a defined id" rule
covers a chat opening; the draft half is in `AppShell`, because a draft *closing* has to put home
back.

`backOf` gains a `home` arm: **no back button.** There is nothing underneath it to go back to, and
a `<` that dismisses to a blank editor is the "close a window that is not a window" the host's own
header note rejects.

### 4.2 The three steps

Each step is `done | blocked | waiting`, computed by a pure function so it can be tested without a
daemon. Only the first non-`done` step gets an enabled control.

| Step | Done when | Read from | Action when not done |
|---|---|---|---|
| **Engine** | daemon `state === "running"` | `useLocalDaemonControls().status` | `Start the engine` — the existing `start()`. While a start is in flight the row says so and nothing is enabled. |
| **Agent** | at least one vendor is *launchable* **and** has a credential configured | `machines.get(localMachineId)`: `capabilities`, `unavailable`; `machine.providers.read`: `reference` per vendor | Two different actions, because they are two different problems — see §4.3. |
| **Folder** | `projects.length > 0` | `project.list.result` | `Choose a folder` — opens the existing `AddProjectDialog` on the local machine. |

The Engine step is `waiting` for nothing else; the Agent step is `waiting` while the engine is
down; the Folder step is `waiting` until both pass. A `waiting` row states the fact rather than the
dependency ("waiting for the engine"), so it reads as a sequence rather than an error.

### 4.3 The agent step, in detail

Two failures wear the same "you can't start a chat" symptom and have nothing else in common:

- **Not installed.** `unavailable` names the vendor with the resolver's own sentence
  (`AvailabilityProbe` returns `not found`, or the reason `CADRE_CLAUDE_PATH` failed). The action is
  **Install Claude** / **Install Codex**, which opens the vendor's install page in the system
  browser. CADRE does not install anything.
- **Installed, no credential.** The binary resolves but `machine.providers.read` reports no
  `reference` for it — no `oauthAccount.emailAddress` in `~/.claude.json`, no selected provider in
  `~/.codex/config.toml`. The page **hands over the exact command**, select-all, with a Copy button:
  `claude auth login`, `codex login`, or `gemini`. Both of the first two were read off the real
  CLIs' `--help` on 2026-09-06 rather than recalled.

**Why the command and not an in-app terminal.** The first draft of this section had the button open
a plain shell (`shell.open`) and type the login command into it. That is not buildable here: the
`shell.*` family exists in `protocol` and in `cadred`, and **nothing in the GUI renders a shell** —
`TerminalView` is bound to a session's pty, not to a free terminal. Building one is a feature of its
own, not a step in this. So the page does the honest small thing: name the command exactly, put it on
the clipboard, and *notice when it worked*.

Noticing is the part that makes handing over a command acceptable rather than a dead end. The page
re-reads `machine.providers.read` every 5s while an agent is still outstanding, and stops the moment
one is ready. Nothing on the wire announces that a vendor wrote its own credential file, so a poll is
the only way; it is a local file read, and a set-up machine asks once on mount and never again.

CADRE still writes no vendor file (`cadre-providers-auth-design`): the vendor owns its own login, and
what this page owns is telling you what to run and seeing that you ran it.

The step is satisfied by **any one** vendor, and **exactly one vendor carries a control** — a
signed-out one ahead of an absent one, because signing in is one command against an install. The
others are listed with their state and no button; two primary buttons under one heading is the fork
in the road §D5 exists to remove, and the first screenshot of this page had exactly that.

### 4.4 The hub

Once every step passes, the same page becomes what a local workspace shows between chats:

- **New chat** — primary, the existing spawn draft on the local machine.
- **This machine** — the four machine-settings sections (General/folders, Permissions, Providers,
  View), each a link through `openMachineSettings`, which replaces this route in the same host.
- **App settings** — the connection section, for the daemon URL and display name.
- A short line naming what is set up: the engine's version, which agents are ready, how many
  folders.

That last line is the reason the page stays after setup. A hub that only ever said "New chat" would
be a worse empty editor than the watermark; a hub that reports the machine's state is the surface
this app did not have.

## 5. Auto-start

`useLocalDaemon` gains one behaviour and keeps every invariant it documents.

- A new `autoStart` option, defaulted **on** for the desktop app and off in tests and scenarios.
- It fires **once per hook instance**, guarded by a ref, when the first settled probe reports a
  state `canOfferStart` accepts — that is, "nothing is listening", never "a port is held by
  something else" and never "the last start failed".
- It goes through the same `runAction("start", …)` as the button, so it takes the same busy latch,
  cannot overlap a probe, and reconnects through the same `onRunning` callback.
- A failure lands in exactly the state a failed manual start lands in. **No retry**, no backoff, no
  second attempt on the next poll: D2's rule is that a crash loop the user cannot see is worse than
  one they can.

### 5.1 What the user sees

`DaemonUnavailable` is untouched — it owns copy and layout for a *failure*, and an automatic start
in flight is not one. `AppShell` shows a `EngineStarting` state instead while `busy === "start"` or
`status.state === "starting"`, headed "Starting the engine" with the one-sentence explanation of
what the engine is.

The failure copy is improved in place. Today it reads *"CADRE drives agents through a `cadred`
daemon on this machine. Nothing answered at:"* followed by `cadre up`. It becomes an explanation
that names what the engine does (runs the agents, watches the folders, and keeps running when the
window is closed), says the app tried to start one, and offers Retry, Start and Open log folder —
with `cadre up` kept only for the web build, where it is still the only thing that works.

## 6. The sidebar

`WorkspaceNav`'s four rows take a `disabled` state from one exported predicate, `navBlocked`: *is the
active context local and **not connected***. Disabled rows keep their labels and gain a `title`
naming the reason, so a reader who hovers is told rather than left guessing. Nothing is hidden —
D5's rule, applied one level out. `aria-disabled` with a guarded click rather than the native
`disabled`, so the reason stays reachable from the keyboard.

**The connection, not the daemon probe.** The first cut read `useLocalDaemonControls().status`, which
is the app's probe of a local *process* and settles only where a Tauri host can run
`cadre daemon status`. Served from a plain browser against a healthy daemon it never settles, so
every row went inert over a working connection — `plugin-real-daemon.spec.ts` spent five minutes
trying to click Plugin Store. The connection is what these pages actually need, it is true in every
build, and it does not ask a second subsystem whether the first one is well.

## 6.1 What the auto-open of Settings becomes

`AppShell` opened Settings on Connection by itself on any daemonless launch, to put the reader in
front of the Start button. The app presses that button now, so the two are competing helpers: the
dialog would arrive over a problem already solving itself.

It is narrowed rather than deleted, to *stopped, no diagnosis, and **not** startable* — where
Settings really is the only move. Both halves of that are load-bearing: gating on `canOfferStart`
alone merely **defers** it, because the stopped probe then never spends the once-per-session ref and
the dialog opens the moment a start succeeds, over a running engine whose socket has not reconnected.
An e2e caught that; `App.test.tsx` fences it.

The workspace switcher at the top and the account corner stay enabled: joining a relay is a real
thing to do from a machine with no engine, and it is the one route out of local mode.

## 7. Testing

Every behaviour here is falsifiable without a daemon, and each of these must fail before the change:

1. `stepsOf(...)` — a pure function over daemon status, machine row, provider snapshot and project
   list — returns exactly one enabled step, and returns the *first* outstanding one. Table-driven
   over the eight combinations.
2. The agent step distinguishes *not installed* from *no credential* and names the different action.
3. `useLocalDaemon` auto-starts once for a `stopped` probe, and **not at all** for `port-in-use`,
   for `failed`, or for a second probe after a failed auto-start.
4. The home page opens for a local context with no session and no page; it does not open for a
   relay context, and it does not displace an open Search.
5. The sidebar's nav rows are disabled with the engine down and enabled with it up.
6. A local machine with zero sessions still draws its chat-list row, and pressing its name opens
   machine settings.

Plus screenshots of the three home-page states (setting up, one step left, hub) and an e2e case
walking a cold local workspace from "no engine" to "New chat" clicking only the enabled control.

## 8. Deferred: the auth probe

The agent step above reports *configured*, not *working*. A stale OAuth token, a dead proxy in
`ANTHROPIC_BASE_URL` or a revoked key all read as ready here and fail at the first turn.

The next spec adds a `machine.providers.probe` command: resolve the route the way `session_env`
resolves it, spend one trivial turn against it, and cache the verdict against the inputs that
decided it. Then this page's agent step becomes three-valued — *not configured*, *configured*,
*verified* — and the automatic selection of the working route among `cli`, `settings-file` and
`profile` becomes possible, because there is finally something that can tell them apart.

It is separate because it touches `protocol`, `cadred` and the generated Rust, and because
everything above ships and is useful without it.
