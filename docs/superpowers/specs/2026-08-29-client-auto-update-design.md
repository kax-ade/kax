# Client auto-update

**Status:** design approved 2026-08-29. Supersedes the "No auto-update." line in `docs/install.md:28`
and the auto-update entry in `2026-08-08-runtime-transport-distribution-decisions.md` §"Out of scope
for Preview".

**Scope:** Windows and macOS. Unsigned (see §8). Linux, delta updates, release channels, staged
rollout, rollback and standalone-CLI updating are out of scope; §9 says why for each.

---

## 1. Why this is not the usual Tauri updater walkthrough

Claude Desktop and Codex can restart themselves silently because nothing of the user's is running
inside them. CADRE is the opposite: the thing an update would disturb is a fleet of live agent
sessions, and losing one costs the user real work.

Three properties of this codebase set the whole design, and each is load-bearing:

**The daemon is not a child of the app.** `cadre daemon start` performs a detached spawn and exits
(`crates/cadre-cli/src/control.rs:461`, rationale at `:413-432`); the GUI never spawns a daemon
itself (`packages/client/src-tauri/src/exec.rs:8-10`). Nothing stops it on quit, by decision D3
(`packages/client/src/daemon/useLocalDaemon.ts:16-18`). **So restarting the app costs the user
nothing.**

**Stopping the daemon destroys every live session, permanently.** `SessionManager::stop_all` walks
every session id and kills the vendor CLI (`crates/cadre-daemon/src/ops.rs:2291-2293`). Nothing
adopts them back: `crates/cadre-daemon/src/durability.rs:26-46` states the invariant outright —
*"The row is not adopted. A PTY master cannot be inherited by a process that did not create it."*
The conversation survives as a transcript and can be re-spawned, but that is a **fresh** vendor
process reloading context, not a resumed one. **So restarting the daemon is expensive and must be
the user's choice.**

**Version skew between app and daemon is already a hard failure.** While the protocol is 0.x a
differing minor is incompatible (`packages/protocol/src/version.ts:54`), enforced by close code
4426 (`crates/cadre-forwarder/src/forwarder.rs:2234`). Today the user is handed
`PROTOCOL_MISMATCH_HINT` — *"update both sides to the same CADRE release, then `cadre daemon
restart`"* (`version.ts:88`) — which is a correct instruction and a dead end.

Those three together produce the design: **split the two units, make the app update free, and turn
the existing skew warning into the button that fixes it.**

---

## 2. Two units, split

| unit | contents | moved by | cost to user |
|---|---|---|---|
| **App** | `cadre-desktop.exe`, webview assets, **and the on-disk `cadre.exe`** | `tauri-plugin-updater` | ~zero; sessions survive |
| **Daemon** | the *running* `cadre.exe` process | `cadre daemon stop` then start | **destroys live sessions** |

The installer always stages the new `cadre.exe` on disk and **never** restarts the daemon. An app
update therefore lands the machine in deliberate, visible skew. That is not a defect being tolerated;
it is the point. The skew is what the banner in §4 exists to resolve, at a moment the user picks.

### Rejected: one indivisible update

Simplest by a wide margin, and it is what the first draft proposed. Rejected because every release
would then destroy live sessions, and the *app* half — which is free — would be held hostage to the
daemon half's cost. A user mid-task would learn to refuse updates entirely.

### Rejected: versioned staging directory

The Chrome/VS Code/Squirrel model — the daemon runs from `~/.cadre/bin/<version>/cadre.exe`, staged
and re-exec'd at start (there is already a re-exec path at `crates/cadre-cli/src/exe.rs:12`). It
avoids lock contention on every platform and makes rollback nearly free. Rejected for this cut as
disproportionate: it needs new machinery in `paths.rs`, `resolve_native_cli` and the CLI start path,
plus disk GC, and it changes what `cadre up` means for a terminal user. §3 buys the same property
for one `.nsh` file. Revisit if rollback becomes a requirement.

---

## 3. Replacing `cadre.exe` while the old daemon runs

macOS needs nothing: replacing a bundle does not disturb a running process, which keeps its inode.

Windows forbids *overwriting* a running executable but permits *renaming* it. Measured on the
development machine, 2026-08-29:

| test | result |
|---|---|
| Overwrite the running exe | **fails** — "being used by another process" |
| **Rename** the running exe | **succeeds** |
| Write a new binary into the freed name | **succeeds** |
| Original process after the rename | **still running** |
| Delete the renamed `.old` while running | fails — access denied |
| Delete it after the process exits | **succeeds** |

So: a `NSIS_HOOK_PREINSTALL` macro renames a locked `cadre.exe` to `cadre.exe.old` and the installer
writes the new binary into the freed name. The old daemon runs on from the renamed file until the
user restarts it. Stale `.old` files are swept best-effort at the next install and at daemon start —
best-effort because row 5 of that table says the sweep *must* fail while the old daemon still lives,
which is a normal state and not an error to report.

### Gotcha: process path stops identifying the binary

In the same measurement, after the rename the OS still reported the process's `Path` as the
**original** name — Windows caches the image path at load. This matters because `CLAUDE.md` and the
`stale-daemon-fakes-a-bug` note both instruct matching a process `Path` against the binary to
identify a stale daemon. After a swap that technique silently stops discriminating. **The reliable
discriminators are `daemon.info.cadreVersion` and `nonce`.**

The shell orphan reaper matches on image *name* (`crates/cadre-shell/src/registry.rs:191-202`), which
a rename does not change, so it is unaffected.

---

## 4. The skew banner becomes the daemon updater

The surfaces already exist and already render exactly this class of warning:
`packages/client/src/components/DaemonControls.tsx:183-184` (a `Note` fed by `protocolSkew`) and
`packages/client/src/components/StaleEngineNotice.tsx` (dismissible-per-boot build-skew banner).
Both gain an action instead of a new surface being invented beside them.

`probe_daemon` deliberately never refuses (`crates/cadre-cli/src/probe.rs:153-155`), so version data
is readable even when a *client* connection would be refused. That gives two urgency levels at one
surface:

| state | app usable? | treatment |
|---|---|---|
| `cadreVersion` matches | yes | nothing shown |
| patch skew | yes | quiet, dismissible banner |
| minor skew (4426) | **no** | blocking prompt; this is the 4426 dead end, now actionable |

Copy names both versions and the stakes, e.g. *"Daemon is v0.1.0; this app ships v0.2.0. Restarting
it will stop 2 running sessions."* Confirmation is required whenever the session count is non-zero —
today's stop path has no confirmation at all (`useLocalDaemon.ts:316-318`), which was fine when only
a human in a terminal triggered it and is not fine when an update prompt does.

The comparison is `daemon.info.cadreVersion != APP_VERSION`. No new version-sync machinery is needed:
`packages/client/src-tauri/src/paths.rs:764` already pins `tauri.conf.json`, `src-tauri/Cargo.toml`
and `crates/Cargo.toml` to one value and fails the build if they drift. "The daemon version this app
ships" *is* the app version.

---

## 5. `activeSessions` on `daemon.info`

`DaemonInfoResult` carries no session count (`crates/cadre-protocol/src/generated.rs:1265-1303`), and
in the incompatible case the client cannot issue `session.list` to obtain one — the connection is
refused before it can ask. Without a count the blocking prompt cannot state the stakes, which is the
one thing it exists to do.

Add **`activeSessions: number`** to the `daemon.info` result: additive, visible to the probe, and
safe under patch skew by the same additive-change contract the transcript converters already rely on
(`packages/client/src/components/transcript/convert.ts:350`). Authored in Zod
(`packages/protocol/`), regenerated into `crates/cadre-protocol/src/generated.rs` — never hand-edited.

A daemon older than this change omits the field. The banner then says "unknown number of sessions"
rather than guessing, and still requires confirmation.

Count `SessionStatus::Running` only. A real roster is mostly `ended` sessions, so raw list length
would be wildly misleading (`crates/cadre-cli/src/format.rs:200`).

---

## 6. Update flow end to end

1. Check on launch, then every 6 hours. Download silently to disk — always safe, disturbs nothing.
2. Offer "Install and restart". Sessions are untouched, so this needs no confirmation. Beside it,
   once, offer **"Always install at launch"** — taken, it installs now and every future update
   during startup, with no further prompting.

   > **This was "apply on quit" until the NSIS template was read.** No *silent* on-quit install
   > exists here. `WindowsUpdateInstallMode::nsis_args` passes `/R` in both silent modes (`passive`,
   > `quiet`), and the template's `.onInstSuccess` answers that flag with
   > `nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe"` — it relaunches the app. An
   > update applied as the app closed would reopen the window the user had just shut.
   >
   > `/R` cannot simply be removed: it is emitted by `install_mode.nsis_args()`, a different link in
   > the argument chain from the user's `installerArgs`, so `clear_installer_args()` does not touch
   > it (`updater.rs:801-816`). `basicUi` is the one mode that emits no flags and therefore does not
   > relaunch — but it is interactive by design, and `install_mode` is global config with no
   > per-call override, so taking it would make the ordinary "Install and restart" button interactive
   > and non-restarting too. So on-quit is a **bad trade**, not an impossibility; the earlier wording
   > here overstated it.
   >
   > At launch the identical relaunch is *correct*: it leaves them running the new version, which is
   > the whole objective. So the constraint chose the design rather than blocking it. Opt-in and
   > remembered in the settings document (`autoInstallUpdates`), default off, so nothing installs
   > unprompted on a machine whose owner never agreed.
3. The installer runs. Tauri exits the app itself before the install step; the `on_before_exit` hook
   is where any app-side cleanup goes. **The daemon is deliberately left running.**
4. The app relaunches on the new version, sees skew, and shows the §4 banner.
5. The user restarts the daemon when it suits them. Graceful stop first: a force kill truncates
   transcripts and leaves stale `live_session` rows that make the *next* daemon refuse to resume
   exactly the conversations the user was in the middle of
   (`crates/cadre-cli/src/control.rs:860-862`, `crates/cadred/src/daemon.rs:594-598`).

Budget for a slow stop. `stop_all` is serial with an untimed `await_pump` per session
(`ops.rs:2291`, `crates/cadre-daemon/src/manager.rs:608-615`); `cadre daemon stop`'s 10 s cap
(`control.rs:43`) is a port-free poll, not a per-session bound, after which it escalates to
`taskkill /T /F`. The UI must show progress rather than appear hung.

---

## 7. Feed and release pipeline

A **static Tauri manifest**, not the GitHub-specific endpoint: this repo is private, so an
unauthenticated release URL would 404. A plain `latest.json` is host-agnostic, which keeps the
option of moving off GitHub later without touching a shipped client.

Endpoint base comes from a build-time `CADRE_UPDATE_FEED_URL`, set in the release workflow exactly as
`CADRE_OFFICIAL_RELAY_URL` is at `.github/workflows/installer.yml:139`. **Unset disables the updater
entirely**, so a fork building its own installer does not phone home — the same boundary that setting
draws between "a build" and "our distribution".

Only list platforms actually built. Tauri validates every entry in `platforms` before it reads
`version`, so a placeholder macOS entry would break Windows updates.

New `.github/workflows/release.yml` on `v*` tags: build the matrix, sign with
`TAURI_SIGNING_PRIVATE_KEY`, emit `latest.json`, publish to
[`AlayaCapybara/gear-cadre-releases`](https://github.com/AlayaCapybara/gear-cadre-releases) — public,
so the updater can fetch without credentials while this repository stays private.

**One rolling `latest` tag, replaced on every release**, rather than a tag per version. The feed URL
is compiled into clients that have already shipped, so it has to stay constant while versions move;
a per-version tag would not. The version therefore comes from `tauri.conf.json` — the value the
artifacts actually carry — and never from the ref, which also deletes the class of bug where a
dispatch from a branch wrote a branch name into the manifest.

The cost is real and worth stating: **no download history and nothing to roll back to.** Replacing a
release removes the previous installers. Acceptable while the updater only moves forward; revisit
alongside rollback (§2's staging directory).

> **The minisign private key is unrecoverable.** Lose it and every existing install is permanently
> orphaned — no future update can ever be verified. Back it up outside CI before the first release.

This signature is Tauri's own integrity check and is independent of OS code signing.

---

## 8. Signing is deferred, deliberately

No Apple Developer ID, no Windows certificate; consistent with the existing unsigned-for-Preview
decision. The reasoning is that OS signing mostly fixes the *first* install, downloaded through a
browser, while updates applied **by the updater** largely bypass both gatekeepers: no
Mark-of-the-Web means no SmartScreen prompt, and an in-place `.app` replacement is not re-quarantined.
Integrity of the update channel is carried by minisign over TLS regardless.

Adding signing later changes the release workflow only — not the manifest, the split, or the swap.

Two things will bite when it lands, recorded now so they are not rediscovered:

- [tauri#11992](https://github.com/tauri-apps/tauri/issues/11992) — `externalBin` sidecars break
  macOS notarization. Open since 2024-12-17, `needs triage`, **zero comments**, no maintainer
  diagnosis, no workaround but removing `externalBin`, which CADRE cannot do. Treat as a risk rather
  than a blocker: the reporter's environment shows `tauri-cli 1.5.11` beside `@tauri-apps/cli 2.1.0`,
  a v1/v2 mismatch nobody ruled out. Needs a spike before signing work is scheduled.
- The `cadre` sidecar must be a **universal binary** on macOS (`--arch arm64 --arch x86_64`). Tauri
  builds the Rust shell universal but does not do this for sidecars.

---

## 9. Non-goals

| excluded | why |
|---|---|
| OS code signing | §8 |
| Linux | No packaged-app test harness exists; WebKitGTK exposes no CDP equivalent, so it would ship unverified |
| Delta updates | Full installers are a few tens of MB; complexity buys nothing yet |
| Channels / staged rollout | The feed shape supports adding them later; nothing needs them now |
| Rollback | Would require the §2 staging directory |
| Standalone CLI auto-update | A CLI-only install has no updater host; `cadre` users update by re-running the installer |

---

## 10. Testing

- **Drift guard** that `tauri.conf.json` references the `.nsh` hook, in the style of the existing
  `paths.rs` guards — packaging config that silently stops being referenced is this repo's
  established failure mode (`installer.yml:9-19`).
- **Rust unit tests** for the staleness verdict: match, patch skew, minor skew, unparsable, and
  absent `activeSessions`.
- **Client tests** for the three banner states plus the confirmation gate at zero / non-zero /
  unknown session counts.
- **Protocol round-trip** for the new field, including a daemon that omits it.
- **An e2e scenario** in `packages/client/src/scenarios/registry.tsx` rendering the banner.
- **One manual packaged run** for the rename-swap itself. It cannot be covered in CI: `installer.yml`
  is Windows-only and manual-dispatch, and the swap needs a real install plus a running daemon.

New behaviour gets a test that fails without the change — break it, watch it go red, put it back.
