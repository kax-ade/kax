# Known limitations

## Clerk sign-in and recovery

The official relay accepts AlayaLab/Clerk browser sign-in only. Self-hosted relays keep local
password login unless their operator enables Clerk. Older desktop builds that only offer a
password form need updating for a Clerk-only relay; CLI browser device approval still works.

Clerk sign-in does not recover CADRE encryption keys. Keep the first-device recovery code or
an exported recovery key, or approve the new device from one that holds the key. Existing local
accounts require an operator to link their verified Clerk identity; email matching never links
accounts automatically. Passwordless account deletion uses the relay's browser account page.

CADRE is an **alpha**. This page lists what it does not do yet, what it does differently from
what you might expect, and the few places where the app shows something that does not work.
It describes the current release. Where a limitation is tracked, the issue is linked.

If you only read one section, read [Sessions live on one machine](#sessions-live-on-one-machine).

## Interface languages

Cadre's catalog is available in English, Simplified Chinese and Japanese. Some account screens,
the embedded editor, plugin-provided interfaces and daemon/provider messages still use their
own language. Changing the interface language does not translate existing conversations.
The separate **Agent reply language** setting controls reminders added to new messages.

## Video references use file paths

Attached video files are limited to 32 MiB each. The composer previews supported local codecs,
but forwards the original file through a path in the prompt. CADRE does not send native video
input to Claude, Codex or other agents, extract frames, or guarantee that an agent can analyze
the file. The prompt retains the original filename and byte size as source provenance. The
preview is local to the composer; a sent video is represented in the transcript by its reference
text and staged path. See [Video references](./user-guide.md#video-references).

## Composer plan review

The [one-message plan review](./user-guide.md#reviewing-a-plan-before-starting) uses only Claude
configured in the target machine's Prompt enhancement settings; Codex/Gemini assistance is
unavailable, although either can execute an approved message. It requires an updated daemon and
a Claude CLI that accepts `--safe-mode`; older CLIs fail visibly. Generation has no tools or
repository/media access, is bounded to 120 seconds and 20,000 characters per request/revision,
and spends that machine's provider credits. The plan is local to the mounted composer, with no
pending-review persistence across closing, navigation or relaunch. Approval sends the original
request and reviewed plan through the existing session path and leaves native permission mode
unchanged.

## Game Library

[Game Library](./user-guide.md#game-library-starters-and-existing-folders) stores organization, local display-name/cover overrides and the default games directory in this client's IndexedDB, separated by connection/machine/viewer. There is no cross-device sync; clearing browser data loses that organization while retaining machine game files/manifests. Up to 200 entries and 512 KiB metadata are stored. Covers accept PNG/JPEG/WebP up to 512 KiB, 4096 pixels per side and 16 megapixels. Mutations require Web Locks; arbitrary folder inspection requires an updated daemon and machine-owner access.

Inspection scans selected/immediate-child game roots and bounds nested-repository/configuration discovery to 4,000 entries and 6 levels, reporting incomplete trees. Explicit trust covers the whole named scope, not a frozen content signature; normal Send/tool approvals still govern agent execution. Inspection uses the existing Git/Perforce detection probes and shows their warnings. The existing filesystem check-then-use symlink race remains; exclusive creation prevents replacement of existing target files. Adoption performs no Git conversion, dependency install or project-hook execution. Partial folders are retained for manual inspection, with no automatic repair/cleanup. Resolve a retained-folder notice by inspecting and explicitly adopting/restoring that folder before another creation or adoption can write into a different path. Copied duplicate manifest IDs and replaced/missing retained manifests are refused; there is no fork-ID UI yet. An authorized Open may leave its non-destructive project registration after the frame closes or connection changes; it will not create a stale draft. If storage remains unavailable during failure recording, the saved operation can remain marked as interrupted or running; its retained folder path is still shown. Original starters are minimal starting points; Godot launch and gameplay are separate from creating files.

An unresolved folder notice can be explicitly dismissed with **Dismiss notice and keep files**.
This forgets its recovery notice only; it never deletes, repairs or changes the folder. Copy
the shown path before dismissing it if you want to inspect the retained files later.

## Game Design

[Game Design](./user-guide.md#game-design-in-project-files) edits game files, rather than syncing separate browser metadata. Local drafts last while the frame remains open; save before closing. A valid game manifest and a relative `NOTES.md` are required. Legacy Ideas references can be read up to 4 MiB. New images are static PNG/JPEG/WebP, up to 512 KiB and 16 million pixels; 24 linked references, 96 retained upload files and 32 MiB retained images are allowed. Files are never deleted automatically; manage retained files outside the editor when full. Language/leaderboard settings are design plans, not translations, published score services or a runtime settings contract.

The service refuses linked paths, special files and hardlinked write targets, bounds reads, and rechecks fingerprints/file identity before atomic replacement. Portable Node paths cannot prevent a malicious concurrent process swapping directory components during reads/opens/replacements or writing after the final check; this is not a transactional sandbox. Reads are per file, not a cross-file snapshot. A dispatched write can finish after the tab closes. Chapters use unique title and exact body identity: moving unchanged text is allowed, and delete/recreate with identical text is indistinguishable.

A stopped writer can leave `.cadre-design.lock`. An error offers **Recover stopped owner lock**, which only removes a verified stopped local host/PID after rechecking the lock. Unknown, remote or live owners remain for manual inspection; PID reuse safely refuses recovery. Refresh and retry explicitly after recovery.

## Game Build

[Game Build](./user-guide.md#game-build-flows-skills-and-recipes) libraries live in this client's
IndexedDB and do not sync across clients. Export a backup before clearing site data. User skill
switches affect only prompts prepared in this plugin. Packaged skill switches affect future native
chat startup, not existing sessions; older daemons do not advertise those controls. Snapshots are
prepared instructions and do not imply that checks ran. The separate project-scoped
[Run Game Build](./user-guide.md#coordinated-build-execution) editor executes native coordinated
builds on macOS, Linux, and Windows for the local owner; it requires clean named Git branches and
supports consented nested repository adoption (rejecting unadopted nested repositories). Managed
shutdown receipts and owned check process groups/job objects do not isolate programs
from your OS account or guarantee deliberately escaped descendants stopped. Ownership is checked
when integrating committed changes; it is not filesystem confinement. Ownership uses ASCII paths
only. Unknown provider errors/reset times require explicit reconciliation; no reset is inferred
from prose. Active restart uncertainty cannot restore spending or automatically replay input,
merge, check or landing. Checks run in separate fresh worktrees on the same commit, use mutable
local tools/environment, and establish only their own configured command results. Separate Claude
image appraisals are opinions of retained captures; they do not certify gameplay or performance. Retained worktrees, check copies and Git refs consume
disk until you explicitly clean them outside this editor. Recipes need an
explicit reported failure. Automatic learning and outcome statistics are disabled.
Builds reads actual project sessions/children, held turns and selected-chat repository commits.
Explicitly selected native runs expose joined execution/custody facts, frozen-command evidence,
retained passing commits and text morning exports for registered local-owner projects. Reads fail
closed when scope or journal identities change. The reported spendable sample is not new spending
authority. Native capture evidence and exact retained playable handoff currently require macOS or Windows;
coordinated execution and nested repository adoption support macOS, Linux, and Windows. Live worker images require matching running native
task/session/capture custody and disappear when unavailable. A clean observed HEAD does not prove a
build came from that commit; exact provenance requires the native private-checkout build path.
Vision judging supports Claude only, requires an explicit model and fresh confirmation for each
paid turn, and may leave the actual served model unknown. Missing criterion scores keep the total
unknown. Cancel requests shutdown; an unconfirmed exit quarantines its isolated slot until daemon
shutdown. Restarted running judgments become uncertain and are never replayed. Captures/appraisals
do not certify full gameplay, frame pacing or physical phones. Supplemental imported
score/result/merge/capture claims remain unverified and grant no native authority. See the
[Builds guide](./user-guide.md#builds-board-and-external-reports).
Changing account, machine or plugin state stops subsequent draft writes. A skill preference or
project registration already sent while authorized may still finish; it is not rolled back.

## Offline and imported model actions

[Model actions](./user-guide.md#offline-and-imported-model-actions) includes 252 offline CC0
Quaternius motions and bounded world-rest retargeting for explicitly mapped humanoids. It preserves
target geometry, materials, inverse binds and proportions. Complete finger chains use palm geometry;
incomplete hands leave all finger tracks unanimated. Unmapped or ambiguous bones need review.
Nonuniform/negative scales, animated scale/changing limb lengths and unsupported interpolation are
refused. Local exact-rest copy remains available. Numeric thumbnail cards show the standard library
person, not target-rig fit or engine compatibility. Per-action preview uses the current reviewed
joint map. [FBX intake](./user-guide.md#convert-fbx-for-offline-actions) is an explicit, bounded local
conversion for existing skinned humanoids. Selection no longer passes raw FBX to the main-thread
renderer. Only binary 7.4/7.5 with supported triangle/quad geometry, transform clips and checked
PNG/JPEG textures is accepted; unsupported features refuse instead of silently dropping them.
Phong/Lambert materials use a PBR approximation. Inspect skin, textures and scale before import.
An import receipt records an unverified source association with independently validated browser
output; it does not attest derivation. Assembled 2D rigs/move tuning and engine/provider
orchestration remain separate; this workflow does not create rigs or edit poses.
The game root must be the viewer's workspace; nested-game redirection is unavailable here.
Only one non-Final thing's file binding changes; code references and runtime integration remain
for the author to update and verify. The original model and every retained output stay on disk.

Individual hash/inode checks and the Game Design cooperative lock do not make output, receipt
and catalogue writes transactional or isolate them from malicious concurrent processes. Prepared
receipts require manual inspection. An interrupted rollback can be explicitly reconciled when the
thing already wears the verified original model. Retained receipts stop at 64; manage files outside
the editor when full. Files are capped at 4 MiB, selected clips at 24, result clips at 64 and the
inspection reply at 48 KiB. This is partial Gear Zero model-action parity.
Preserved float accessors share a 1,048,576-component validation budget, including implicit
zeros. The checks cover accessor storage, finite floats, skin/mesh accessor references and
animation references, shapes and increasing times; they are not a complete glTF schema or
optional-extension validator. Existing valid cubic animations can be retained; importing a
new cubic animation remains unsupported.

## Fixed Blender mesh tools

[Fixed Blender tools](./user-guide.md#fixed-local-blender-mesh-tools) support local-owner macOS and Windows
desktop connections with user-installed Blender 4.2–5.x (or the owner-confirmed private official Blender 5.2.1 install on Apple Silicon macOS and Windows x64). Static, self-contained GLBs up to 4 MiB are
accepted; skins, morph targets, animations and extensions are refused. Read-only inspection returns bounded
measurements without retaining an output; simplify/repair/fit produce a separate
reviewable file. They do not bind a thing, update code or establish game-runtime correctness.
Blender runs with the owner's OS access, with fixed scripts, factory startup and auto-execution
disabled; no OS memory/network sandbox is provided. Direct-child cancellation and time/output
limits are not descendant-process isolation. Private results expire after 15 minutes, plugin
disable or daemon restart; they are not durable job history. No automatic installation, general
scripts, agent tool, make-from-text, `.blend` round trip or rigged-model processing is included.
This is partial Gear Zero Blender parity. Imported files remain managed by Game Assets.

## Game Ideas

Chat assistance reserves space for its largest accepted reply before using provider credits, so it can refuse before the saved conversation reaches 256 KiB. Retry a failed reply with **Retry idea reply** to reuse its saved question. Incomplete project paths are retained across handover retries; if the path history fills operation storage, further project creation is refused before any folder is created.

[Game Ideas](./user-guide.md#game-ideas-before-creating-a-project) stores up to 24 ideas, 40 conversation messages per idea and four reference images (4 MiB each, at most 4096 pixels per side / 16 megapixels) in this client's IndexedDB. Clearing site data loses ideas that have not been handed over; there is no cross-device sync. Save brief edits before closing the frame. Unsent message drafts survive switching ideas only while the frame stays open.

Assistance and handover require browser support for Web Locks so live operations coordinate across windows; unsupported hosts refuse these actions visibly. Assistance currently requires the machine's enabled Claude model and updated tool-free idea capability; it is text/caption-only, has no file or image access, and uses that machine's provider credits. Recent conversation context is bounded without truncating the saved archive. Conversation/brief storage has a 256 KiB bound and a separate 128 KiB reserve for the required check, plus 64 KiB for operation status and paths. The design check is model advice, not a playtest. It remains available at the conversation limit, with the result saved separately. Interrupted assistance or folder operations can take up to 150 seconds before a reopened window can recover their saved status. Handover copies selected original images as visual references, creates a minimal starter rather than a finished game, and prepares a chat that starts only on **Send**. Partial folders remain for inspection after interrupted writes; they are never silently removed or reused.

## Sessions live on one machine

**A lost engine is a lost session.** A session's transcript and state are stored only on the
machine that runs it, in `~/.cadre`. They are not copied to the relay or anywhere else. If that
machine is wiped or lost, or its `~/.cadre` is deleted, that history is gone, and nothing can
recover it.

This is a deliberate decision for the alpha. The codebase contains opt-in, end-to-end encrypted
transcript archival, but it is **switched off**, and the official relay stores no archives. Back
up `~/.cadre` yourself if you need the history. Read
[state-directory.md](./state-directory.md) first, because that directory also holds your keys.

When archival is switched on, what an archive can show has these limits:

- **An archive is readable only if it carries a portable CADRE transcript or this version has a
  reader for the agent that wrote it.** Archives written by this version carry a portable transcript,
  which is the session's history as CADRE reconstructed it, sealed with the same key as the raw
  transcript. Older archives hold only the agent's raw file, and only Claude and Codex files can be
  read. Any other archive without a portable transcript shows **Cannot open this archive**. It is
  kept and is not damaged. CADRE does not try to read it with another agent's parser.
- **A portable transcript is written when the session finishes.** A session whose engine stopped
  before then has only its raw transcript in the archive.
- **A very long session's portable transcript may be partial.** It holds at most 24 MB, so the
  oldest events of a longer session are left out, and the archive view says how many.
- **An event the portable transcript records but this version cannot display** is shown as one
  row that names the agent and the event type, with a shortened preview of its contents.
- **The portable transcript is an [ATIF](https://docs.harborframework.com/agents/atif) trajectory,
  but older CADRE versions cannot read the new format.** Archives written by this version store it
  as ATIF v1.7, so tools that read ATIF, such as Harbor's viewer, can open the decrypted document.
  Everything specific to CADRE, such as who sent each message, approvals and plans, is kept under
  the trajectory's `extra.cadre`. An older CADRE version opening one of these archives does not
  recognise the format and reads the raw transcript instead, if it has a reader for that agent.
  Archives written before this change are still read normally.
- **The portable transcript keeps at most 8 MB of images and files.** Pasted images, attached
  documents, tool screenshots and generated pictures are kept, newest first, so a long session
  may lose its oldest ones. Any single item over 8 MB is not kept. An image only linked by URL, or
  a generated image whose file was deleted before the session finished, is not kept either. Each
  one that is missing is marked where it appeared, with the reason, and a note above the
  conversation gives the total. The raw transcript in the archive still has every image that was
  embedded in it.
- **Export as ATIF saves a decrypted copy.** The archive view's **Export as ATIF** button saves the
  history as a zip of `trajectory.json` plus the `images/` it refers to, which ATIF tools can open.
  The saved file is not encrypted. Attached files other than images are saved under `files/`,
  which ATIF does not define, and `extra.cadre.assetFiles` lists where each one is.
- **The portable transcript records token counts, but no cost.** Each agent step carries the
  tokens its model calls used, and the trajectory carries the totals, as Claude Code and Codex
  recorded them. Neither records a price, so ATIF's cost fields are left empty. Calls in events
  that were left out of a partial transcript are not counted in the totals.
- **Subagents are included only while they fit, and only one level deep.** A subagent's own
  conversation is embedded in the portable transcript if its transcript is still on the machine
  that ran the session. All subagents together get at most a third of the 24 MB and of the 8 MB
  of images, shared equally, so each one may be partial. A subagent's own subagents are not
  embedded. The archive view does not show subagent conversations yet; they are in the exported
  ATIF file, where `extra.cadre.subagents` counts how many were left out.

Related:

- **Restarting the engine stops every running session** on that machine. This includes the
  restart the app offers after an update. The transcripts are kept, and sending a message resumes
  the conversation in a fresh agent process.
- **Nothing restarts a crashed engine while the app is closed.** The app starts the engine when it
  opens. `cadre daemon enable` registers a login entry. On macOS and Linux that entry also restarts
  a crashed engine; on Windows it does not.
- **While the app is open, an engine that stops by itself is restarted, up to three times in ten
  minutes.** The app says so once. The conversations the engine was running are interrupted; send a
  message to resume one. After the third restart the app leaves the engine down and says it keeps
  stopping. An engine you stopped yourself is not restarted.
- **An engine that hangs is detected but not restarted for you.** It is shown as *not responding*,
  with a **Restart engine** button that asks before it ends the process, because a restart interrupts
  every conversation the engine is running. Images and older history that failed while the engine
  was down still need their own **Retry** after it is back.
- **An engine ended from outside cannot log its own exit.** A hard kill (Task Manager, `taskkill /F`)
  or a native crash leaves no line of its own in `daemon.log`. The next engine to start writes one
  for it: *the previous daemon (pid …) exited without shutting down*. A stop that `cadre daemon stop`
  had to force is also logged, before the kill. An engine whose event loop stops running for 10
  seconds or more logs *the daemon has stopped responding*, and logs again when it recovers.

Idle-sleep prevention is a best-effort request on the machine executing managed agent turns or
managed plugin service work;
it does not override explicit sleep, laptop-lid or critical-battery policy. It releases while
waiting for a human when no plugin work remains and does not cover external mirrors, terminal
commands, scheduled idle intervals or arbitrary external jobs. Asset Studio and UI Studio
background work require activity heartbeats and release after six continuous hours. Detached
Unreal runners own a separate six-hour request; they survive an engine restart and keep the
opt-out setting from when they started. Linux needs `libsystemd.so.0` and logind permission; failures
appear in the engine log. Preview console floods and CPU/memory pressure are not managed by
this feature. See [sleep prevention](./user-guide.md#keeping-the-working-machine-awake).

## Vendors

Provider switching creates a new chat with history supplied as context; it does not transplant
native tool records between vendors. Native transcript import was checked with the installed CLIs,
but their disk formats are version-sensitive, so cross-provider handover uses the portable transcript
path. It carries normalized text and tool evidence, not image bytes, attachments that are absent from
normalized history, encrypted reasoning or source system instructions. Reattach required files in
the destination chat. Gemini can be a destination when advertised by the machine, but Gemini source
history export is not supported. A fork whose creation reply is lost remains pending instead of
silently spawning another session; reopen the draft when the machine reconnects.
The provider menu requires an ended session or an explicit idle lifecycle event. A live mirror that
cannot report a settled turn must be ended before switching. Delivery interrupted by a client
restart is uncertain; inspect the created chat before retrying to avoid repeating your message.
Provider switching also requires a daemon that advertises deferred-input support; older machines
show an update-required message before creating a fork.

Rewind requires an updated daemon and a managed Claude or Codex chat on the same machine. It
keeps the original chat as a suspended audit record and creates a continuation only on explicit
Send. Optional file restoration is available on macOS/Linux/Windows for turns captured by the
updated daemon; earlier turns keep files unchanged. Only explicitly selected, conflict-free
paths are restored. Files changed between answers or after the last answer are disabled; changes
made concurrently during an answer cannot be attributed separately, so pause other writers.
A second managed agent running in the same, parent or child folder prevents restoration.
Checkpoints exclude hidden paths (including `.env` and `.git`), instruction files, ignored paths,
nested repositories, dependencies/build output, key files, links and special files. Each capture
holds at most 4,096 files, 4 MiB per file and 64 MiB total; each session keeps at most 128 cuts.
A preview offers at most 4,096 paths; additional paths are counted as omitted and kept unchanged.
Scans stop after a two-second work budget; incomplete captures make affected rewinds keep files.
A slow or unresponsive filesystem can delay sending beyond this budget while an active filesystem
call finishes; scans are awaited so they cannot publish file provenance after sending begins.
Checkpoint blobs are capped at 512 MiB and metadata at 64 MiB, with 8 MiB per metadata document.
Oversized writes retain the previous readable document; affected incomplete captures keep files.
Retained staging/backups reserve
at most 512 MiB across 1,024 restore operations; capacity exhaustion refuses new restoration
without deleting recovery. Backups remain beside affected files as hidden `.cadre-rewind-*`
files, even after recovery is discarded. An interrupted restore can be partial; retry the saved
operation or explicitly resume the source to cancel further writes. External processes running
as the same OS user are not isolated: detected races stop restoration and retain displaced bytes
for manual recovery. On macOS/Linux, ordinary permission bits, owner and group are preserved
(inability to set them refuses restoration), files carrying special permission bits are excluded,
and files with extended attributes or ACLs — as well as directories with inherited or unreadable
ACLs — are excluded or refuse restoration. On Windows, the read-only attribute is preserved while
files with explicit or protected DACLs, named NTFS alternate data streams, reparse points
(symlinks and junctions), reserved DOS device names, offline/cloud-placeholder files, and
multi-hardlink files are excluded or refused; case-only renames are flagged as conflicts rather
than restored independently, and because unprivileged Windows processes cannot flush directory
handles or read-only file handles, crash-ordering between project renames and the restore journal
relies on NTFS metadata journaling. A missing parent
directory disables its files rather than recreating unknown ownership, permissions or inherited
access settings.
Checkpoint storage must belong to the daemon user. Its configured state-directory ancestry is
trusted administrative configuration, not an untrusted project path; same-user tampering with
that private storage is outside this protection boundary.
Directory identity is rechecked around writes, but a
same-user process can still relocate a directory between the final check and the filesystem call.
Missing media, ambiguous message locations, an unsupported native fork point, an earlier
image-only input without a native cut identity, or recovery exceeding 2 MiB refuses the operation.
Any steered input or another person's or plugin's waiting input must be settled or withdrawn
before rewind. The daemon retains at most four recovery payloads and 128 operation records per
source, within 16 MiB of total rewind history. Discard completed recoveries to release their bytes.
The original chat stays suspended until explicitly resumed, including after a failed stop.
An uncertain continuation launch is never repeated automatically; inspect the machine before
retrying. Recovered sends whose acceptance was lost remain uncertain after a client restart.
Sending stays blocked until you inspect the created chat and explicitly mark the input delivered
or prepare another send. The daemon does not deduplicate a repeated input by its client message ID.
Referenced local images use the shared filesystem authorizer's path-based policy. As documented
in `crates/cadre-fs/src/authorizer.rs`, it cannot bind authorization to an opened filesystem object:
a concurrent writer replacing an ancestor with a link can redirect a read after authorization.
Read-only callers cannot perform that swap through the filesystem API, but a cooperating writer
can. Rewind inherits this limitation; actual byte ceilings do not close the pathname race.

**Claude Code and Codex** are the supported agents in this alpha.

**Native provider accounts require the machine owner.**
[`cadre provider-accounts`](./user-guide.md#separate-provider-login-accounts) and the desktop
Providers page create isolated Claude/Codex login homes and select one for future new CLI-auth
chats. Login runs locally through the vendor CLI; authenticated relay machine owners can manage
and launch accounts remotely. Collaborators cannot read the private account list or restart a
protected account. Provider **Test** and owner-started prompt enhancement use the selected login.
Per-account quota refresh needs a matching running session with native quota support; it never
starts a paid turn. Missing measurements remain unknown and old readings are marked stale.
Retirement keeps credentials and existing sessions;
it does not sign an account out. A login interrupted with CADRE must be retired and replaced,
so a surviving vendor login cannot change credentials under a session. Codex transcript restoration remains unavailable if the vendor
has swept the original rollout file.
Managed profiles require a CADRE-owned state directory. An unclaimed directory can continue
running ambient sessions, but refuses account management and does not store account pins.
With the process sandbox enabled (including the desktop default), managed native launches grant
read and write access to only the selected account's validated private home directory
(`<state_dir>/provider-accounts/{claude|codex}/<uuid>`) while keeping the rest of the state
directory (`daemon.lock`, `config.json`, account index, pins, quota metadata, and sibling account
homes) denied. Ambient home overrides cannot point into any reserved `provider-accounts` tree,
including another state directory's store.

**Claude needs the Claude host that ships with the app.** Installers 0.2.20 to 0.2.22 were built
without it (#1366), so on those versions Claude is unavailable and only Codex can start a chat.
Reinstall from a later installer. When the engine cannot use a vendor, the new-chat provider menu
lists it as **unavailable**, with the engine's reason and fix, and the vendor's page under
**Machine settings → Providers** says the same at the top; neither hides it. The reason is not
carried over a relay, so for another machine the menu says only that it cannot run the vendor.

**Antigravity is experimental.** CADRE runs Gemini sessions through `agy acp`.

- Sign in by running `agy` in a terminal. CADRE does not read Antigravity's sign-in configuration.
- Stopped Antigravity sessions resume in place over ACP (`session/resume` / `session/load`) when you
  send a message.
- The picker offers **Default** and the model IDs you add locally. CADRE does not import an
  Antigravity model catalog.

The desktop setup tutorial links to vendor installation instructions and reuses the provider
configuration panels from Settings. Installing an agent and signing in still happen through the vendor's own tools.
Local machine Quick setups are available only in the desktop app.

## Subagents: direct input depends on the provider

Whether you can type directly to a subagent depends on what the provider supports for that child:

- **Claude**: Claude offers no way for a client to message a subagent directly; only the main agent
  can, so use **Ask the parent** to draft a message in the parent chat.
- **Codex**: When an open Codex subagent advertises direct input (`canInput: true`, e.g.
  multi-agent v1 — including between turns while the child thread stays open), CADRE shows a message
  field at the bottom of its tab and routes messages through `session.subagent.input` under the
  parent session's write role. Under multi-agent v2 (or once the child thread closes), the tab stays
  read-only and offers **Ask the parent** instead. A Codex subagent can only be stopped while it is
  working on a turn.

## Session-to-session communication

- **Same daemon, same binding, non-terminal targets for write mode.** Session-to-session `fork` and
  `write` calls operate within one daemon and never cross relay bindings. Write mode refuses
  terminal (`pty`) sessions because byte writes into a terminal cannot carry daemon-stamped peer
  provenance, and refuses dead or occupied sessions.
- **In-memory peer grants.** Explicit `session.peer.grant` permissions live in daemon memory for the
  lifetime of the participating sessions and are cleared when either session stops or the daemon
  restarts; forked children always start with zero peer grants.
- **Fire-and-forget with a 4-hop cap.** Neither fork mode nor write mode blocks to return the
  target's reply, and chains deeper than 4 hops are refused until a human sends a direct turn.

## File links in the chat

- **Show in folder and Open with default app are for files on this computer, inside the chat's
  work.** They are greyed out for a chat on another machine and for this machine reached through a
  server, and hidden in a browser. They refuse a file outside the chat's project, its worktrees and
  the chat's working folder, even though **Open in Cadre** can open such a file. Use **Copy path**
  for those.
- **On Linux, Show in folder opens the folder but does not select the file**, because `xdg-open`
  has no way to.
- **Network paths are not opened.** A path to a shared folder (`\\server\share\…`) is not drawn as
  an image or underlined as a link. Neither is a relative path in a chat whose working folder is on
  a network share.
- **Some paths in Chinese text are not found.** A relative path whose first folder name starts in
  Chinese and continues in English or digits, such as `文档v2/a.md` written right after Chinese text,
  is read from the English part on. A path that contains a full-width bracket or comma is cut there.
  A web address written straight into text ends at its first Chinese character.
- **Videos a message names are counted per stretch of text, not per whole message.** When an
  answer has text, then a tool call, then more text, each stretch of text gets its own players, its
  own limit of three and its own "N more videos". The same video named in two stretches can then
  get two players, or a player beside an embed of it in the other stretch.
- **The "N more videos" button can move.** If a video named earlier in a message only appears on
  disk later, the button may jump to an earlier paragraph and fold away players you had already
  expanded.
- **On Windows, the same video written in different letter case gets two players**, for example
  `C:\Out\Run.mp4` and `c:\out\run.mp4` in one message.

## Not in the alpha

These are either absent or switched off in this release:

- **Terminal (PTY) sessions.** Every session runs as a structured chat, not as a mirrored
  terminal. This includes `cadre run claude`, which uses a terminal session.
- **Switching vendor mid-session.** A session stays on the vendor it was started with. To change,
  start a new session.
- **Self-paced loops.** `/loop` needs an interval (for example `/loop 10m <prompt>`). Without one,
  the composer asks for one and nothing is sent.
- **Deleting a session.** There is no Delete. Use **Archive** to file a chat away.
- **A plugin's turn is attributed on a best-effort basis, and two cases lose it.** When a plugin
  sends a message into a chat — typed text, or an image it staged into your workspace and sent with
  the prompt — the turn is stamped with the plugin's id and marked machine-authored: the transcript,
  and so every viewer, shows that a plugin composed it rather than a person. That
  covers the whole of the turn's life, **including the ways it can fail to arrive**: a message that
  sits in the send queue behind a busy session is drawn as the plugin's while it waits, and one that
  is refused, or stranded by a lost connection, is reported as the plugin's rather than handed to
  you as a draft you never typed. Two exceptions, and both are about the notice rather than the
  record:
  - The notice is **one per chat**, so a message that failed while you were already holding a failed
    one keeps the notice **you** already had — your words, rather than a sentence about the plugin's.
  - When several plugins' messages are stranded together, **the first is named and the rest are
    not**. One notice, one sentence.
  **One destination is refused rather than attributed:** a plugin's message *typed into a terminal*
  is declined rather than accepted and shown as yours. A message there that names a colleague is a
  different thing and is accepted as everywhere else — it is held for that person rather than typed
  into the CLI, so there is no terminal turn for the stamp to be missing from. You see the refusal; the plugin's own call
  does not, because a plugin's send is acknowledged when the app dispatches it rather than when the
  engine accepts it, and closing that gap is a change to the plugin API's contract rather than to
  attribution.
  Rebuilding a chat from the vendor's file keeps the stamp. When CADRE has forgotten a chat — the
  engine restarted and read the session back from the transcript — or when you scroll back further
  than CADRE still remembers, the turns come back from the vendor's file, which has the words and not
  who composed them. CADRE keeps a separate record of who composed each turn it delivered, so those
  turns come back attributed as they were sent. Two situations still lose the stamp:
  - **An archive.** An archive is the vendor's own transcript file copied byte for byte, plus a
    portable CADRE transcript rebuilt from that same file when the session finishes. The vendor's
    format has nowhere to record who called CADRE's plugin API, so neither copy has it, and an
    archived session shows the turn as an ordinary one.
  - **An older engine.** The stamp rides the message, so an engine that predates the field drops it
    on live input and records an ordinary turn. This one needs both ends updated. A turn delivered
    by an older engine was also never recorded, so it still reads back unattributed after an update.

  The record has limits. It holds the most recent 16,384 turns the engine delivered, so the oldest
  turns of a very long history fall back to what the vendor's file says. Queued messages from
  different senders that go to the agent together are not recorded, because one turn in the
  vendor's file then holds several authors. A turn is matched by its exact words and the time it was
  sent, and each record matches one turn only, so a reworded copy is not matched, and neither is the
  same text typed straight into the vendor's own tool later.

  Treat the label as a **report by the sending client**, not as provenance the engine verified: a
  plugin acts over your own signed-in connection, so nothing on the engine's side can check the
  claim. It is honest about a turn you consented to; it is not a defence against a client that lies.
- **Mobile.** The phone layout runs as a mobile browser PWA (`/mobile.html`) and as a Capacitor 8
  iOS/Android app in the repository (foreground-only, no push notifications or background
  sessions; credentials use iOS Keychain / Android Keystore on the installed app). Signed App Store
  and Play Store builds are not published yet.
- **Intel Macs and Linux on ARM.** No build is published for either.
- **Code signing.** The installers are unsigned. See [install.md](./install.md#3-install) for the
  Gatekeeper and SmartScreen steps and how to verify the checksum.
- **Removing a single machine from a relay.** `cadre uninstall` removes CADRE from a machine (see
  [uninstall.md](./uninstall.md)), but nothing in the app or the CLI deletes the relay's record of
  that one machine. Ask the relay's operator. Deleting your whole account does remove every machine
  you enrolled ([user-guide.md](./user-guide.md#deleting-your-account)).

**Remote workspaces are an experiment.** The desktop app starts local-only: joining a server,
workspaces, invitations and machine sharing are all behind **Settings › Experiments › Remote
workspaces**, off until you switch it on, on that device only. Switching it off hides servers you
already joined without signing you out, and the engine keeps any relay enrolment it already had.

**Turn-lock is an experiment.** By default everyone in a session can send at any time, and the
engine orders the messages. The one-person-at-a-time mode is under **Settings › Experiments ›
Turn lock**, off until you switch it on, and it applies to that device only.

## Plugins

**You can install a plugin that CADRE did not ship.** A package can come from a file, a directory, a
URL, or the registry's catalog, and none of that is behind an experiment switch. A new install
starts with the **Zero theme** and the **Desktop Pet**; the studio plugins (Gear Zero, Godot Play,
UI Studio, Asset Studio and the 3D previewer) are bundled but start off, because they were built for
the maintainers' own studio work and are not part of the supported alpha. An install that already
had any of them keeps them. The Unreal plugins (Unreal Project, Build, Test, Crash Triage, Content
Audit, DataTable, Insights, Assets, Live and Farm) are bundled and start off too; they have been run
against Unreal Engine 5.7 on Windows only. Unreal Farm's machine-to-machine call has been tested
against a real relay but not yet between two physical machines; it finds the project on the build
box by this chat's own folder path unless told another, so two checkouts at different paths need
`remoteWorkspace`. Unreal Live talks to the editor over the engine's own
Python Remote Execution. While it is on, any process on the same computer can drive that editor too;
with the engine's defaults (bound to 127.0.0.1, multicast TTL 0) nothing beyond the computer can, but
a project that changes those settings exposes it to its network.

**The Plugin Store opens a plugin for the project, not for one chat.** When a plugin can open for
a project and the selected project has a folder on the machine, **Open** in the Store uses the
project, and there is no way to choose the current chat from there instead. This is by design, so a
tab survives switching chats. See [Opening a plugin from the Plugin Store](./user-guide.md#opening-a-plugin-from-the-plugin-store).

**Plugin tools for agents have four limits.**

- They are offered only in chats the machine's owner started. A chat a collaborator started over the
  relay gets none, because a tool call runs with the owner's authority.
- A tool's result is text and data for the agent. It cannot show its own interface in the chat.
- A tool that changes something waits up to ten minutes for your answer, then is refused.
- The Gemini (experimental) agent does not receive plugin tools.

**Plugin skills and prompts have these limits.**

- Skills reach Claude and Codex chats run by CADRE's own drivers. A Claude chat running in a
  terminal (`cadre run`), the Gemini (experimental) agent and a chat a collaborator started get
  none.
- A chat keeps the skills it started with. Turning a plugin on or off changes the skills of the next
  chat, not of one already running.
- A prompt arrives in the chat as the full expanded message, not as the short `/` command you typed.
- A prompt is sent as typed, not expanded, in a chat running in a terminal, and in a message that
  also @-mentions someone.
- A prompt takes everything after the command as one `$ARGUMENTS`; it has no named arguments.

**Agents are plugins, but only the three built in can run.** Claude, Codex and Gemini are listed in
the Store as plugins and can be turned off there. A plugin package describing any other agent is
refused when it loads (it appears under *Not loaded*) and cannot be published to the registry,
because this release has no way to run a driver that is not compiled into CADRE. Turning an agent
off takes effect at once on the machine you are using; on a remote machine the new-chat pickers keep
offering it until that machine next connects, and choosing it there is refused with the reason. An
older desktop app connected to a newer machine lists the three under plugins made for a newer CADRE.

Installing third-party code is the largest thing on this page, so the limits that remain are worth
reading in full rather than skimming:

- **Permissions are declared, and `data:*` and `downloads` are enforced.** A manifest lists what it
  wants, and CADRE enforces `data:sessions` and `data:git` per method on the `plugin.data.*` read
  API (`machine`, `sessions.*`, and `presence` require `data:sessions`; `vcs.*` require `data:git`),
  in addition to refusing the whole family to any plugin that declares no `data:*` permission.
  `downloads` is enforced mechanically by changing the frame's sandbox. Other declared permissions
  (such as `network` or `storage`) remain disclosures rather than runtime sandboxes.

  **The gate is on `plugin.data.*`, and a plugin can carry its own bridge.** A bundled plugin whose
  frame calls host methods this build compiled for it — the Desktop Pet reading the active chat to
  choose what to say, the 3D previewer reading a model file out of the checkout — is not going
  through that API at all, and a manifest declaring nothing does not stop it. Those methods are the
  host's code, written for that one plugin and reachable only by it, so this is a statement about
  what the `data:*` gate covers rather than a hole in it: **what the feature removal above closes is
  the shared read API, not every way a bundled package reads something.**
- **A plugin that declares `panel` and nothing else is treated as one that declared no data
  permission.** `panel` is about drawing a surface inside a host panel; it carries no data reach of
  its own, so a section that declares only `panel` is refused the `data:*` family exactly like a
  manifest with an empty list.
- **For a file or a URL, the permission list is shown *after* install, not before.** Adding a
  package from a file or a URL confirms the **source** — the path or URL, verbatim — plus one fixed
  sentence about the posture below, because the manifest is inside an archive nothing has opened
  yet. The list of what the plugin declares appears on the package's row in the Store once it is on
  the machine. So the order is: add, then read what you added, then disable it if you do not like
  the answer. A **registry** install is the exception: its confirmation lists the permissions the
  registry's copy of the manifest declares, before anything is fetched. That list is the registry's
  claim; nothing compares it with the archive's own list at install, so the package's row is still
  the authoritative one afterwards.
- **The read API reads a loop only from the live stream, has no goal read, and has one way to be
  misled about a plan.** Limits a plugin author meets by writing against the family rather than by
  reading a changelog:
  - **`sessions.loop` answers only for a chat this app is watching.** `plugin.data.*` answers
    `machine`, `sessions.list`, `sessions.summary`, `sessions.rounds`, `sessions.subagents`,
    `sessions.events`, `sessions.plan`, `sessions.loop`, `presence` and the four `vcs.*` methods,
    and nothing else. `sessions.loop` answers the newest **loop** — a prompt a session re-sends on a
    schedule — exactly as the app's own Summary card shows it, in the protocol's `LoopData` shape.
    The engine emits a loop only on its live stream, never into the vendor's transcript file, so
    `sessions.events` cannot reach one and `sessions.loop` knows only what this app has received
    live: its `held` field is `false` for a chat this app has not attached to, and then an absent
    `loop` means "unknown", not "none". When `held` is `true` the answer is what the Summary card
    shows and no more: for a chat no longer open it may be from an earlier visit, and because the
    engine keeps only a bounded window of recent events to replay, a loop that has not changed for
    a long, busy stretch can be missing from both. The loop's `prompt` is included unless the call passes
    `redactPrompts: true`. There is **no goal member**: the `goal` event kind exists, but nothing in
    the engine emits it yet.
  - **`sessions.events` is a bounded window into the transcript, not a read of the session's current
    state.** The page is byte-bounded, and a plan (`goal`, `loop` and `mcp_status` too) is a
    *replacement*: the newest event is the whole state. So an over-budget page places the window's
    newest event of each of those kinds first, and never keeps an older one in place of a newest it
    had to drop — a page that holds a plan holds the newest plan in its window. `skipped` counts what
    went and `skippedKinds` names its kinds: if `plan` is not among them and the page has none, the
    current plan is further back and paging reaches it; if `plan` is among them and the page has
    none, the window's newest plan did not fit, and an older page only holds superseded ones. A
    larger `maxBytes` for the same page brings it back when the caller's budget was what excluded it,
    but not when the plan — alone, or beside a newer `goal`/`loop`/`mcp_status` — is larger than the
    whole page envelope; then this method cannot deliver it. **`sessions.plan` is the other way to
    ask**: it answers the plan the app's own Summary card draws — the newest one in the live stream
    and the history the app has read in the background — plus how much of the history that is
    (`complete`, `reading`, `partial`, `unread`). Its answer is only as complete as that background
    read, which covers chats open in a panel and stops at the memory budget below.
- **The app holds a bounded amount of each chat's older history.** Every chat open in a panel has
  its history read to the start in the background — the Summary toggle shows a small pulsing dot
  while that runs — so its Goals list does not depend on how far you scrolled. That history lives in
  memory, so it is capped: **24 MiB of events per chat**, and **96 MiB across all chats in every
  workspace**. Closing the last pane for a chat releases its replay, older history and loaded Review
  events immediately. Reopening reads the history again; the desktop keeps a small saved preview
  for the first paint. A chat that is still open keeps its history, so with
  several very long chats open at once the one being read stops short instead. A page read in
  the background while you are scrolled up lands above what you are reading without moving it. A chat larger than the per-chat budget — on one developer's machine, about 1% of
  transcripts — is read in the background only that far: its Goals list says an older plan may
  exist instead of claiming there is none, though you can still scroll back past that point by hand,
  and what you scroll in is held beyond the budget.
  A chat on an engine that cannot page history at all is not read in the background either.
- **What *is* enforced is a plugin's scope, and it is narrower than your own access.** A contribution
  declares the level it may stand at — machine, project or session — and that is checked on every
  open, so a session-bound section cannot read another session. That is a real bound, and it is the
  one that keeps a session-bound section off another session's data. Together with per-method
  `data:sessions` / `data:git` enforcement above, a plugin can read only the data slice it declared
  within its authorized scope.
- **A plugin runs with your permissions.** It acts over your signed-in connection, as you. There is
  no separate plugin identity and no per-plugin account.
- **A third-party plugin can read session and git data through the data API when declared.** That is
  the family of reads the API was built for, and the panel kinds exist to display it. Each method
  checks its specific permission (`data:sessions` for `machine`/`sessions.*`/`presence`, `data:git`
  for `vcs.*`), and a manifest with no `data:*` is refused every member of the family. The API
  cannot *send* data anywhere — there is no webhook method, no
  upload, no GitHub write — but that is a statement about the API rather than a sandbox. A frame's own
  network reach is **unresolved**, and a plugin that runs a background service has the machine itself.
- **The gesture rule covers what a plugin asks the host to do, and not a background service.** When
  a plugin types into a chat or writes to your machine, CADRE asks you first and shows you what it
  is about to do — **once per plugin per chat**, after which you can choose "Allow for this chat"
  and it stops asking for that plugin in that conversation; the dialog still shows the first
  request in full. **A plugin that runs a `node` service is not covered by any of that**: the
  service is a child process of the engine, running as the engine's user with no sandbox. The engine
  does authorize each call it forwards to the service — the plugin's own scope, and the caller's
  share role — but the service's process has the machine, and nothing records *which* plugin asked
  once the call is inside it. The install screen says so. You can turn the confirmations off
  entirely under **Settings › Experiments › Let plugins act without asking**; that skips the
  question, not the record — a turn a plugin sends into a chat is still attributed.
- **The registry checks a package's integrity, not who published it.** A download is verified
  against a SHA-256 the registry serves, so a corrupted or substituted *transfer* is caught. The
  registry computes that digest itself from the bytes it stores, and **no package carries a
  signature**, so a registry that served a matching digest pair for malicious bytes would not be
  caught by anything. Publishing *to* the registry is authenticated (an account, or a mapped GitHub
  Actions workflow); what you get *from* it is not attested.
- **One unreadable plugin no longer hides the rest.** A package CADRE cannot read is dropped **on
  its own** and named under **Not loaded** in the plugin Store, with the reason; the other plugins
  on that machine are unaffected. A package built for a newer CADRE is the usual cause.
  Large lists of malformed contributions are repaired the same way, including when the schema
  parser cannot collect all of their errors; readable contributions and neighbouring packages remain.
- **The Summary card's git section is the Git plugin, so turning the plugin off removes it.** There
  is no built-in git section any more ([#1226](https://github.com/DASHUIBOJI/gear-cadre/pull/1226)).
  Git (`cadre.git-panel`) is on by default, and is turned on once when an app or engine is
  upgraded ([#1157](https://github.com/DASHUIBOJI/gear-cadre/issues/1157)) -- with GitHub beside it,
  unless Git was already on, in which case GitHub keeps whatever state it had. Both halves are
  needed: a chat on a machine whose engine has not been upgraded yet still has no Git section until
  Git is turned on for that machine in the Store. A Git or GitHub update still waiting on its
  permission screen is left off. Turning Git off afterwards removes the section until it is turned
  back on.
- **HTML panel sections are height-clamped, and a panel view's input needs the plugin's help.** Three
  limits in the panel API itself, all recorded here because a plugin author meets them by writing
  against the schema rather than by reading a changelog:
  - **HTML sections auto-size within `64 px`–`600 px` and scroll past the cap.** An HTML
    `panelSection` starts at a definite initial height (`150 px` for `sizeHint: "compact"`,
    `240 px` for `sizeHint: "full"`) and grows or shrinks to fit its content via the frame loader's
    height observer or an explicit `cadre-plugin-bridge.panel.resize` `{ height }` call, clamped to
    `64 px`–`600 px`. Content taller than `600 px` scrolls inside the frame rather than expanding
    the Summary card without bound. Sections using the [native panel API](./plugin-panel-api.md),
    including Git and Core, use the host's normal layout and overflow controls and are not subject
    to the iframe cap.
  - **A view's input reaches the frame only if the plugin reads it.** A frame can now open one of
    its own plugin's panel views with an input, and ask the host to open a web address behind a
    confirmation ([how](./plugin-panel-api.md#opening-things-from-a-frame)). The input arrives on
    the view's `init` message; a frame built on a version of `@cadre/plugin-frame-runtime` that does
    not expose it opens on its default view. The input is kept with the tab but is not part of its
    identity, so one view at one place is one tab: opening it again with another input replaces
    what that tab shows rather than opening a second tab beside it.
  - **A panel view cannot be `frame: "native"`; only an editor can.** A native frame stays alive,
    hidden, while its tab is in the background, which Godot Play's editor needs for its game view.
    A panel view never gets that: its frame is torn down when you switch to another tab and rebuilt
    when you come back, so its in-frame state does not survive a tab switch. A manifest that still
    declares `frame` on a panel view loads, and the field is ignored.

## Limits a relay sets

A relay bounds what one account and one machine can take, so that one account cannot use up a
relay other people share. The defaults below are the ones a relay runs with unless its operator
changed them.

- **Machines per account: 25.** Enrolling one more is refused with "machine quota exceeded". Every
  enrolment counts, including a machine you reinstalled, and nothing in the app or the CLI removes
  one yet: ask the relay's operator to remove the ones you no longer use.
- **Running sessions per machine: 100.** A new session started past that runs on the machine, but
  the relay does not store it or show it to anyone -- including the device that started it, which
  cannot open it. It is judged again the next time its state changes or the machine reconnects. A
  running session nobody has touched for a day stops counting.
- **Connections from one network address.** A few dozen unauthenticated and about a thousand in
  all. An office behind one address is well inside this. Past it, the app's connection fails and
  retries on its own.

## Sharing is desktop-app-first

Sharing a machine, setting roles, and inviting people to a workspace are done **in the desktop
app**. There is no `cadre share` and no `cadre users` command. The CLI covers enrolling machines
(`cadre login`, `cadre machine add`, `cadre invite`) and running sessions (`cadre spawn`,
`cadre attach`, `cadre ps`). See the [user guide](./user-guide.md#3-working-with-other-people).

**Clickable HTTPS invite links work in the browser; `cadre://` links are pasted.** Reusable
workspace invite links (`https://<relay>/join?code=…`) open the relay's browser `/join` page,
where the person signs in or registers first and can then open CADRE or redeem the link directly in
the browser. The desktop app still does not register its `cadre://` link type with the operating
system, so a raw `cadre://join?code=…&relay=…` link is pasted into the app's **Join** tab (or
copied from the browser `/join` page). Single-use invite codes expire after 15 minutes by default;
reusable invite links can be created with optional expiry and use limits and revoked at any time.
Public workspace discovery and join requests are disabled on a relay unless its operator enables
`CADRE_API_ALLOW_PUBLIC_WORKSPACES`, and **Private (end-to-end encrypted)** workspaces can never
be made public. In a private workspace, changing machine permissions requires a device holding the
machine owner's account root key to sign the share list, and each sharee must have provisioned
their account root key before the machine will seal keys to them.

## Conversations started outside CADRE: when they show as running

CADRE picks up conversations you start elsewhere and shows them in the list:
- Claude Code in a terminal;
- the Claude Desktop app;
- the Codex CLI and Codex Desktop.

One of these shows as **running** (green dot) for as long as a live Claude or Codex process holds
it, however long it has been quiet. It shows as **ended** only when nothing holds it and it has not
been written for **five minutes**. If a process picks up an ended conversation again, the dot turns
green again within a few seconds, before anything is written. Mirrored subagent conversations
inherit their parent process's liveness so quiet subagents stay **running** while their parent is
live.

One case still falls back to the five-minute rule when CADRE cannot see a process holding it:

- **Claude Desktop, if its conversations do not register.** The CLI mode the app uses does register
  as running, and CADRE reads Claude Desktop's session title index (`claude-code-sessions`) as well
  as Codex Desktop's `session_index.jsonl` and `state_5.sqlite` `threads.name` (filtering deleted
  `transcriptUnavailable: true` entries from surfacing as live). Tracked in
  [#571](https://github.com/DASHUIBOJI/gear-cadre/issues/571).

Before this rule, a conversation left open and quiet read as ended for about a fifth of the time it
was open ([method and numbers](./perf/mirror-liveness.md)).

## What still reaches the relay

End-to-end encryption covers **session content**: prompts, replies, tool calls and their output.
It does not make CADRE invisible to the relay. Once a machine is enrolled on a relay, the relay
keeps these in the clear, because discovery and routing need them:

- accounts, devices, and workspace membership;
- machine names, owners, and when each machine was last seen;
- the fact that each session exists, which machine it is on, its state, and when it changed;
- workspace project names, and the path of any folder you file under a project;
- presence (who is viewing which session) and which providers each machine can run.

The full table, and what relay-only mode does about IP addresses, is in the
[user guide §6](./user-guide.md#6-what-the-relay-can-see). A machine that has never been enrolled
sends nothing to any relay.

## Account keys are trusted on first use

A machine hands session keys only to devices that the account's recovery key has certified. It
checks those certificates against the account's recovery public key, which it records the first
time it sees that account. For the owner that is usually at enrolment. For each person the machine
is shared with, it is the first time they are granted access. Clients record each machine's key
the same way.

- **The first contact is taken on trust.** Nothing can check a key that arrives before anything
  was recorded.
- **A device whose account has no recovery key cannot be certified.** Nothing blocks it for that
  reason, but nothing vouches for it either.
- **A reset recovery key is refused.** If someone resets theirs, this machine stops sharing keys
  with them, and the desktop app shows a notice. The machine cannot tell a real reset from a
  substituted key, so it does not re-record on its own. To accept the new key, delete that
  person's entry from `~/.cadre/root_pins/<binding>.json` and restart the engine. For the owner,
  re-enrol the machine instead.
- **A device that has never been certified** is refused once that account has shown at least one
  certified device. Signing in on it again with the recovery key certifies it.
- **The relay still says who a machine is shared with.** These checks protect the keys of the
  people it is shared with. They do not confirm that a share the relay reports is one you made.

## Commands run from replies

Reply commands are subject to the daemon's command timeout, output-size, ownership, and
reconnection rules. A completed result is delivered once, while an interrupted or uncertain
command stays visible for status recovery.

## Approvals depend on the agent asking

CADRE routes a tool-call approval only when the agent CLI asks for one:

- **Claude**: your own `~/.claude/settings.json` cannot switch approvals off in a CADRE session,
  because CADRE does not load it. An administrator's **managed policy** can, and CADRE then shows
  an error in the session rather than staying silent.
- **Codex**: asks only when a command needs more than its sandbox allows, and only when the model
  chooses to ask rather than report the failure. In **Ask for approval** that sandbox is
  `workspace-write` (the chat's folder and the temporary directory are writable), whatever
  `sandbox_mode` your Codex configuration sets
  ([#1436](https://github.com/DASHUIBOJI/gear-cadre/issues/1436)), but your
  `[sandbox_workspace_write]` settings still apply: `network_access = true` there lets network
  commands run without asking. A network command is usually tried inside the sandbox first, so it
  fails once in the chat before Codex asks.
- **Codex in Full access** cannot go back to **Ask for approval** while a reply or a subagent is still
  running: Codex keeps the sandbox a reply started with, so CADRE refuses the switch until it ends.
  The same holds for leaving **Approve for me**: a running reply keeps Codex's reviewer.
- **Approve for me** lets the agent's own reviewer (Claude's auto mode, Codex's automatic review)
  approve what it judges safe. Those approvals are the vendor's, not CADRE's, so they do not appear
  as approval requests in the chat.
- **Antigravity** routes the approval requests it receives over ACP. CADRE does not inspect
  Antigravity's approval configuration.
- **Computer use in Antigravity** asks for every call, including screenshots, in chats with
  approvals on. CADRE's plugin tools are unavailable in Antigravity sessions.

**Do not rely on approval routing as a security control** without checking the agent's
configuration on the machine that runs it. The details are in the
[user guide §7](./user-guide.md#7-when-you-are-not-actually-asked-what-approvals-cover).

## Computer use

- **macOS and Windows only.** Linux has no download yet.
- **An agent that can run commands can reach the screen without asking**, if it chooses to call the
  driver itself rather than through its tools. Approvals for clicks and typing are a guard against
  mistakes, not a security boundary — the same rule as every other approval
  ([above](#approvals-depend-on-the-agent-asking)).
- **The driver version is pinned** to the one CADRE was tested with. A newer cua-driver arrives with
  a CADRE update; the Update button appears when the installed one differs.
- **The permission status can read "Unknown"** on macOS until CuaDriver's own background app is
  running. **Grant access** starts it; **Check again** then shows the real state.

## Local security boundary

The engine listens only on `127.0.0.1`. It refuses connections from web pages. Until a
connection presents a per-boot token that other local users cannot read, the engine answers one
request identifying itself and nothing else: no transcripts, no commands. **Any program running as your own user can still drive it**,
because it can read that token, just as it can read everything else in `~/.cadre`. That includes
the agent itself: an agent can connect to its own engine and **approve its own tool calls**, so
approvals are a control over what remote collaborators do, not over the agent. It is the same trust
you already give your agent CLIs. For the same reason, an approval or answer given over that local
connection shows the name the connection claimed with **"(local, unverified)"** after it. Only a
name the relay stamped has been checked. DESIGN.md §10 has the exact boundary.

The app and the `cadre` command make the engine prove it holds that token before they send it, so a
program that takes over the engine's port after a crash is not handed it. One mix of versions is
not covered: if an engine **older than 0.3.0** is started on a machine where a newer one is
already running from the same state folder, the older one refuses to start for ten seconds, then
treats the running engine as gone and fails to bind its port. Stop the newer engine first, or use
one version.
The display name in **Settings → Account → Local workspace** changes this local identity;
it does not rename your relay account or make the local identity verified.

**Update Claude** and **Update Codex** close every running process of that CLI on the machine,
including sessions in a terminal or an editor, and their unsaved work is lost. The window lists them
before you confirm, and only the processes in that list are closed. A process that starts after
you confirm is left running and named after the update. Two kinds of process are never in the list
and keep running the old version until they are restarted: a CLI started through an interpreter (an
npm install of Claude runs as `node`), and a process belonging to another user on the machine,
which CADRE cannot close. If the executable setting changes after you confirm, the update is
refused and you are asked to check again. On Windows the list cannot show the folder each process
is working in, so every row says *folder unknown*.

**Restart Codex app-server daemon** in Codex's machine settings restarts the daemon managed by
the Codex CLI. It can interrupt work in Codex Desktop or another client using that daemon.
CADRE's own writable Codex sessions use separate app-server processes. Older Codex CLIs
without `app-server daemon restart` report an error when this action is requested.

A project folder is a place CADRE's file tools may write anywhere inside, so the engine refuses to
add a drive or file-system root, your home folder, a folder above it, or a system folder as a
project. Pick the project's own folder instead. A chat started in one of those folders still runs,
but CADRE's file tools will not write there, and the chat shows a notice saying so. Desktop agent
launches also run under the process sandbox, so their child processes receive the sandbox's
workspace and temporary-directory grants rather than unrestricted access to your account. The
daemon, browser clients, relay peers and plugins still use the separate `fs.*` authorizer, which is
why that API protection remains in place. A process started directly from a terminal is outside
this default unless its caller sets `CADRE_SANDBOX=on` and supplies the sandbox runtime.

On Windows, **Uninstall sandbox** in Quick Setup (or `cadre sandbox uninstall`) removes the
shared account and network filters, so it also affects Gear Zero and other apps using the runtime.
Stop agents first. Runtime CA files remain, and agents require **Enable sandbox** again afterward.

On Windows, PTY adapters and reply commands run inside the pinned sandbox using an in-sandbox
ConPTY bridged over the broker's piped stdio, preserving interactive input, live resize, full
output draining, exact exit codes, and parent-death / Job Object descendant cleanup. Readiness
checks verify Windows Filtering Platform (WFP) network egress blocking behaviorally without
elevation and fail closed if the filters are inactive. Windows cancellation terminates the
supervised process tree. Abrupt death cannot run the JavaScript cleanup callback; the runtime's
next initialization performs its documented ACL crash recovery. This change does not add a
provider login/profile-copy flow. SDK, ACP, and PTY input uses a local named pipe because the
native runner consumes its own stdin. The pipe limits access to its owner and sandbox account and
requires a random capability before forwarding environment, control, or protocol bytes. The inner
executor generates that capability and returns it through the runtime's private output channel; it
is absent from command lines and files.

The sandbox runtime and its Node dependency directories must be outside writable workspace and
temporary-directory grants. A launch refuses an overlapping installation, including a development
checkout used as the agent's own workspace. Select a separately installed runtime with
`CADRE_SANDBOX_RUNTIME` for that case.

## Windows and Linux window controls

The desktop app draws its own window buttons on Windows and Linux. Two things the system's own title
bar did are missing:

- **Windows 11 Snap Layouts**: hovering the maximize button does not show the layout picker.
  **Win+Z** opens it, and dragging the window to a screen edge or corner still snaps it.
- **Linux button layout** is read from GTK's `gtk-decoration-layout` setting. GNOME sets it, and KDE
  and Xfce copy their own button order into it; a desktop that does neither gets GTK's default
  (Close only, on the right). Resize from the window's edges as usual.

## Browser build

The web build of the client, which a relay can serve, reaches machines **only through the relay**,
including the machine it is running on. It cannot start or stop a local engine. For those, use the
desktop app or the CLI.

While a chat is following its newest output, the browser's own **find in page** (Ctrl/Cmd+F) cannot
scroll it away from the end: the chat puts itself back at the end. Scroll up in the chat first, or
use **Search**. A screen reader's virtual cursor is affected the same way in both builds; moving
focus into the chat (Tab) is not. The chat stops following only when you scroll it yourself,
because a page that briefly reflows looks exactly like a scroll and used to stop it following.

The phone layout (`/mobile.html`) shows chats only. Plugins, the file editor, the diff and review
tabs, the terminal view and the Settings dialog are desktop-only; open a chat on the desktop app for
those. Opened offline, the installed app shows its last loaded screen but cannot reach any machine
until the network is back.

## Notifications cover the workspace you are in

CADRE holds one connection at a time, so only the workspace the window is showing can notify; a
session in another workspace cannot until you switch to it.

Within that workspace, over a relay, a client receives a session's events only while it has that
session open. A finished turn, a permission request or an agent's question **in a session you have
not opened in this window** therefore does not produce a notification. An @-mention does, because
the relay sends mention counts for every session. In the local workspace every session on this
machine can notify, open or not.

The persistent bell inbox follows the same event-delivery boundaries. Existing entries survive
workspace switches and restarts, but it cannot discover new requests in an unconnected workspace.
Plan/task state is based on the latest transcript received, not a separate job monitor. A request
answered while disconnected is reconciled when that session's events arrive again. Read state is
per device; it is not synchronized between windows or devices. The inbox retains at most 200 rows.

OS app badges use the host's supported badge API: macOS Dock and supporting Linux desktops;
Tauri does not provide a numeric Windows taskbar badge. Browser badges depend on browser/install
support. The in-app bell count works on every desktop target, even without OS notification permission.

A few platform limits apply too:

- **macOS:** only the packaged app can post notifications. A development build run from `target/`
  has no bundle identifier, and macOS refuses it.
- **Windows:** a development build's notifications are labelled "Windows PowerShell", because only
  the installer registers CADRE's own application id.
- **Linux:** notifications need a running notification daemon (most desktops have one).

## Context compaction and provider limits

Manual compaction requires a live supported adapter: Codex app-server, or a Claude SDK session
whose CLI advertises `compact`. It is unavailable on mirrors, terminal bindings, and unsupported
ACP adapters. Dispatch acknowledgement does not establish that compaction succeeded; the vendor's
transcript is the completion evidence. Custom compaction instructions are not supported.
If a provider accepts compaction but never reports its terminal event, restart that session
before sending more work; CADRE keeps the operation reserved rather than inferring completion.
Claude result correlation relies on the SDK echoing client UUIDs on triggered turn results.
Older producers that omit those UUIDs have not been verified for late compaction results
arriving after a newer prompt begins.

Provider limits are read explicitly from the running session. Older Claude builds, API keys,
proxies, and providers without structured plan telemetry may report no limits. Missing readings
stay unknown, and expired readings stay stale until refreshed; displayed quota never changes the
account or automatically retries work. Quota controls add no provider login or credential-copy flow.

## Game Preview

The optional player currently requires the local Mac desktop and machine owner.
It plays a public static HTML export. Its explicit **Build and preview** action
can run the project’s existing package-manager build script after fresh desktop
confirmation. It does not offer dependency installation, a development server,
LAN publishing or hidden automated playtests.

Builds execute owner-access code without an OS sandbox. Project scripts and
package managers can modify arbitrary accessible files, use the network and
download or install code. A filtered environment and temporary HOME do not
confine that access. Review binds the manifest, recognized lockfile contents,
selected executable identity and output fields; it does not freeze the rest of
the project, dependencies or tool code. Stop nonparticipating writers first.
The five-minute execution deadline requests termination; exit confirmation and
filesystem work can take longer. The 64 KiB limit bounds retained diagnostics,
not script resource use or filesystem writes. Process groups can contain
ordinary descendants, but escaped processes and daemon-crash orphans are not
contained. Export assets need relative URLs (Vite `base: "./"`); absolute-root
asset paths are outside the private serving path and can leave a built game blank.
An unconfirmed child exit holds the build/writer fence until daemon
restart. Builds are not rolled back, and restart is not proof that all project
processes have exited. A failed build/capture keeps the previous player; a native
attachment failure or a lost finish reply after publication follows the existing
player teardown and does not restore the prior player. No automatic retry is made.
Windows, Linux, browser and relay connections explicitly report unavailable.

Game output is frozen until explicit reload. A tab/document becoming hidden stops
the game; returning does not restore in-memory game progress. Desktop or daemon
restart does not resume runs. Capture/source checks can reject concurrent file
changes; they do not promise an atomic filesystem snapshot against another process
writing several files. No persistent game profile is shared between runs.

Game-reported state and readiness are untrusted observations. Contract input uses
named validated actions, and does not synthesize trusted OS input. Snapshots contain
only the native game view and are bounded to 2,048 pixels on each axis and 4 MiB.
A native timer checks responsiveness independently of UI requests and daemon lease renewal.
A preview that does not answer within two seconds is closed; reloading requires an explicit
user action. Console methods are wrapped before project scripts in every frame: at most 256
native entries per top-level document (shared by same-origin child frames), twenty per second,
each at most 1,024 characters. Destructive `document.open`/`write`/`writeln` replacement is disabled so document error suppression stays installed. Other values
are represented without walking object properties or calling project formatters. Sustained
document logging (1,000 calls or 100 errors per second for three seconds) closes that preview.
Uncaught document exceptions and rejected promises are counted without forwarding their values.
Worker diagnostics and browser-internal network/CSP messages have no document-console quota.

The desktop host measures its own physical memory footprint with the native OS API. At 4 GiB
it refuses another preview; at 6 GiB it closes active previews. `game.telemetry` exposes that
bounded host reading and the latest bounded console counters without evaluating the game page,
so a busy renderer can still be diagnosed safely. This is host pressure admission, not renderer
memory accounting. Per-view CPU, JavaScript heap and renderer PID containment,
audio limits and JavaScript instruction quotas remain unimplemented. The telemetry response keeps
those renderer fields explicitly null because public WKWebView APIs do not provide a stable
per-view renderer identity. A busy WebKit renderer can consume CPU or memory before a timeout
or close takes effect. The desktop never guesses a renderer PID or kills a shared process.

The optional input tape records only trusted keyboard and pointer events, capped
at 256 events and 10 seconds. Replay dispatches synthetic events in order without
preserving wall-clock timing. The tape gives no guarantee of determinism, scores
or game state. Tapes are local to one attached run and are dropped when that run
stops or the tab is hidden. Full gameplay recording is unavailable.

WebKit permissions, navigation, temporary storage, CSP and the initialization
guard apply inside the browser. Game Preview has no OS network sandbox. An
engine or browser exploit is outside these guarantees. Keep secrets out of any
public build folder.

Spot evidence currently uses local profile custody, not relay-verified identity or
machine public-key pins. Relay accounts and shared-machine viewers cannot capture
or prepare these drafts. Clearing the local profile identity does not migrate old
records. IndexedDB storage is not encrypted; quotas are logical application
budgets, not guarantees of browser disk availability. Nothing is automatically
reinserted or sent after a crash. Staged attachment files may remain after a
cancelled review and can change independently of the retained operation.

Model-view pixels and settings come from the sandboxed viewer; the host hashes
resource reads but cannot prove the rendered pixels depict those resources. Spot
marks are image coordinates, not mesh/world positions. Comparisons neither align
different cameras nor judge an improvement. History contains bounded sampled
thumbnails, not a video recording or a paused game state. The adaptive cadence
can leave gaps; the 150-frame / shared 48 MiB cap can evict frames before you
comment. Contact sheets contain up to eight retained frames, labelled by offsets
from the selected moment. Cooperative game clocks are untrusted; other games use
host elapsed time. Browser scenarios use daemon and native test doubles.
Verifying native capture and WebKit/WebView2 persistence requires a run on macOS or Windows.

Live controls require explicit game integration. Pause and 1×/2×/4× apply to the
bundled cooperative fixed-step simulation, not arbitrary timers, audio, network,
third-party scripts or a generic engine. Its catch-up budget reports dropped
simulation debt. Callbacks must be synchronous and must not schedule work outside
that simulation; already-scheduled arbitrary work cannot be canceled. A callback
failure faults progression until explicit reset; arbitrary callback rollback is
not promised. Command failures may have partially changed an untrusted game.

Apply changes values temporarily. Optional source bindings add a separate
explicit preview/save flow. Runtime saves are bounded memory
for one player; ordinary reset preserves them, scoped clearing requires a fresh
explicit confirmation and reload discards the whole temporary player. The seeded
random algorithm is versioned, but seed/start alone are not a replay recording:
initial values, saves, callbacks, input and step sequence also matter. Moment
observations and control receipts are game-reported, not independently verified
success or phone performance. The separate Godot pacing workflow runs only a
cooperative project bot and reports its own marks; generic engine adapters,
automatic tuning and independently judged pacing remain separate work.

Optional Live source persistence accepts only a complete matching grouped JSON
values file at `data/values.json` or `public/data/values.json` (256 KiB maximum).
The runtime's source hash is a cooperative declaration. Saving marks the captured
game stale; it neither rebuilds nor reloads. Single-use previews are never retried
automatically. Native-process/exclusive custody does not fence generic fs, sync,
shell or external writers. Retained no-follow handles and final checks refuse
observed file/ancestor replacement, but nonparticipants can race the final
destination or temporary-candidate comparison/rename, or move a parent after its
last check. Negative-zero values are unsupported for source persistence. An
unknown native save closes its player so later controls cannot overlap the
unobserved write. Read the file before retrying. Stop other writers first.

## Where these come from

The architectural gaps are listed in [DESIGN.md §11](../DESIGN.md#11-phased-build-plan) under
"Tracked follow-ups". The alpha scope decisions are in
[#752](https://github.com/DASHUIBOJI/gear-cadre/issues/752), and the alpha release plan in
[#757](https://github.com/DASHUIBOJI/gear-cadre/issues/757).

Phone Check is a desktop Chrome simulation, not physical-phone certification. Its provisional cadence/workload bands are heuristics; JS heap excludes GPU/browser/native/WASM memory. It needs installed Google Chrome and a static public export that works without external requests, workers or child frames. Engine-specific named starts, deterministic game-state seeding, memory-leak diagnosis and automatic post-build checks are pending. One/two-run admission is per service process; separate daemons do not share the admission counter.

## Native writer custody

Daemon-owned Git coordination excludes ordinary Cadre agent launches in overlapping canonical
folders, including symlink aliases. A stop request or an ended chat stream does not release a
writer fence. The daemon requires an observed native process exit; the Claude SDK host must
report the actual managed Claude child exit, so killing only its Node host remains uncertain.

A cancelled or failed launch that returns no process handle remains fenced because its outcome
cannot be proved. Internal coordinator errors identify the held folder; the daemon exposes
`native_writer_fences()` for inspection and `retry_native_writer_exit(id)` to retry a known
reaper. There is no force-clear API. Launches with no returned handle need process inspection;
restarting the daemon is not proof that a writer stopped and does not authorize replaying an
uncertain coordinator operation. These in-memory fences cover one daemon's managed writers;
external editors, other daemons and arbitrary tool/background descendants remain outside this
coordination boundary. Protected workspace isolation (G09) remains deferred.

## Godot pacing

Headless pacing is local-owner-only on the Mac desktop and requires an official
stable Godot 4.7 editor plus authored targets, `pace_bot.gd` and a `Pace` autoload.
It runs scripts with owner access after explicit confirmation. Private project
copies and process limits are not an OS sandbox; absolute file/network access
from project code is not contained. Each profile gets a separate fresh copy;
hidden files, symlinks, hardlinks, special files and dependency trees are not
supported. Capture revision hashes identify exact copied bytes, not an atomic
filesystem snapshot or the current mutable workspace.

Fixed frames and seed support reproducible inputs, but bots can ignore them or
use other clocks/randomness. Marks, including round-relative times, are
game/bot-reported and can be false. Limits can end a run before a six-hour
authored target; the simulation cap is only ten minutes per profile. Missing
complete outcomes fail the measurement. No result is a human-quality judgment,
independent observation, physical-device measurement or tuning recommendation.
Cancelling kills the managed process group; detached processes created by
project code are outside that custody. No automatic tuning, source persistence,
provider spending or registry publication is part of this workflow.

## Runtime leaderboard preview

Game Design validates the Gear Zero runtime board declaration and checks sample scores locally.
It does not run the game, install a runtime leaderboard shim, prove that the build serves the
file, submit scores or publish content. Authoring plans in `.cadre-game.json` remain separate.
Oversized files up to 64 KiB remain readable for repair; larger files need an external editor.

## Gear Zero API parity

Gear Zero Asset Library supports server-granted browsing and known-ID access for generation-enabled
accounts. Purchase-aware account lookup uses `libraryPurchases=1`; Gear Zero still authorizes
browsing and each asset. Accounts with coin billing can read wallet/ledger and explicitly buy an
asset at a fresh exact price through host confirmation. Buying ownership and importing bytes are
separate. A failed import does not refund a purchase; refunds and wallet movements belong to the
server. Servers omitting `downloadCoinCost` remain preview-only.

Cadre flushes a local intent before purchase submission. An uncertain result is never automatically
retried, even after restart. If ownership is still not confirmed by Gear Zero, another POST for
that account/origin/asset is conservatively refused, including rejected requests recorded as
uncertain. The journal permanently retains up to 256 intents across accounts/environments,
including successful purchases. There is no retirement or cleanup UI; full or unreadable storage
refuses further paid purchases.
If permission or quote expiry changes while the intent is being flushed, no POST is sent and the
intent remains retained, so a later purchase attempt is also refused conservatively.
The wallet/library-purchase path does not buy coin balances or refund library purchases.
Finite chat and build generation allowances, message funding, and automatic spending are separate reviewed controls. The owner-only native service
trusts direct calls by the machine owner; plugin frames use host confirmation. OAuth sign-in is
handled separately.

Tripo Membership sign-in and Gear Zero generation require the local macOS or Windows desktop. Direct Tripo Membership supports `text-model`, `image-model`, `multiview-model`, `rig`, `animate`, `simplify` (`/operation/remesh`), and `retexture` (`/operation/texture_model`). When Tripo Membership is enabled and the connected account has credits or an unknown balance, a new Gear Zero direct-Tripo-eligible model request (`tripo.text`, local `tripo.image`, or four-view local `tripo.multiview`) needs explicit owner approval to use Gear Zero coins. Tripo credits and Gear Zero coins are billed separately. Free-first Toolbox routing probes host availability across ChatGPT/Codex, Blender, offline action library, and Freesound (which currently has no bundled provider plugin and therefore falls back to confirmed Gear Zero coins).

Current Gear Zero source-update parity is incomplete: Cadre Sync retains its existing explicit
managed-file overwrite workflow and head/version conflict checks; it does not provide the newer
line/value merge editor or durable mine/cloud conflict resolution. The account/asset update does
not change source download, upload or recovery semantics.

Gear Zero generation remains server-authoritative: prices, balances, capability grants, ownership and refund facts come from Gear Zero. Finite chat/build allowances, message funding and automatic spending each require their own reviewed scope. Ambiguous submissions remain retained and are never automatically replayed without a known job ID; agent tool approvals still apply. Validation uses fake server/fixture billing and does not claim production paid-generation coverage.

Gear Zero Arcade publication and remix controls currently require the local macOS or Windows owner, an existing personal Sync binding and fresh server owner/capability checks. They run in a separate editor; Help delivery and private Sync do not gain public-write methods. Publication targets the currently uploaded playable version with player notifications disabled. No automatic upload-to-publication flow is provided.

A review is single-use and expires after two minutes. The daemon rechecks account, credentials, binding, owner role, versions and remix permissions before writing. Gear Zero's API does not expose a compare-and-swap field for published version or remix permission, so another client's change after the final read can still race this request. A missing write response is uncertain and requires refresh rather than an automatic retry. Tests use fake HTTP and host/scenario substitutes; they make no real public-content writes. OAuth is excluded.


## Review cloud source updates

Gear Zero Sync also offers **Merge cloud changes (review first)** for an existing
private project with a known source base. It prepares a three-way merge in a
private snapshot; resolve any conflicts and review the file list before choosing
**Apply reviewed merge**. This changes local files only. **Undo this merge** restores
the saved local files and source base while they still match the applied result;
a later successful upload ends this undo option. New local edits, stale cloud
versions or changed permissions require another review. Interrupted writes must
be recovered before another operation. Folder names that differ only by case
across versions require a consistent local rename before merging. The feature
requires an updated daemon and source service, and is unavailable in Help delivery.


## Source upload planning

Source upload plans measure metadata before reading selected content and never trim required
source to hide a limit. Only expendable references can stay local, after explicit consent.
Inventory is bounded to 100,000 entries, 4 MiB of path names, 512 bytes per path and 32 directory
levels; projects beyond those bounds require narrower explicit scope. The current upload
contract replaces cloud source rather than carrying cloud-only bytes into the new source tree.
Content-change counts are unavailable when inspection reports held-back or over-limit files.
The no-follow source snapshot route is supported on macOS, Linux, and Windows.

Legacy services without cloud path metadata keep all references included; they cannot safely
trim a path that may already exist in the cloud. File identity and change stamps are checked
on consent and snapshot, including same-size edits.

## Game Export and Godot Play platform support

- **Game Export** (`cadre.game-export`) supports local-owner macOS, Linux, and Windows desktop
  hosts (reviewed static web capture with no-symlink/no-junction containment, slimming, font
  subsetting, GLB texture optimization, touch controls, phone runtime compatibility, and ZIP
  chunking).
- **Godot Play** (`cadre.godot-play`) native plugin services (Godot 4.7 discovery, project/scene/
  values inspection, agent tools, and supervised process custody) support local-owner macOS,
  Linux, and Windows desktop hosts. The Tauri in-window embedded game viewport (`CALayerHost` /
  `CAContext`) remains macOS-only.
- **Gear Zero Sync** Godot Web-export CJK font subsetting and `?lang=en` browser language checks
  support local-owner macOS, Linux, and Windows desktop hosts; Keychain/Credential Manager
  secret storage remains macOS and Windows only.

## Game Assets catalogue

[Game Assets](./user-guide.md#game-assets-requirements-and-file-evidence) supports bounded arrays
or version 1 `things`/`needs`/`assets` documents, up to 128 rows per source. Unknown supported fields
and container shape are preserved; ambiguous/future/malformed sources are read-only. Drafts live
only while the frame remains open. Static literal-path evidence misses computed/runtime references;
absence is not integration proof. Sources and files are read individually, not transactionally.

Scans cap depth 12, 2,048 entries per walk, 512 assets (4 MiB each/64 MiB total), and 512 supported
source files (128 KiB each/4 MiB total). Exceeding limits reports warnings and Unknown negative usage.
Reference shelves hold 32 paths; remaining references stay in their requirement rows and are
fingerprinted separately, up to 128 unique reference reads / 64 MiB per snapshot. Changed or
unreadable selected references refuse draft preparation. Snapshots last
two minutes and four are retained per service process. Large metadata may exceed the 60 KiB page
bound and requires shorter source content. Explicit baselines are local project files; there is no
build/chat attribution. Prepared quoted context caps 24,000 characters; pending composer seeds cap
48,000. Draft preparation never sends a turn or proves a paid-generation consent.

Imports allow two retained staged files of 4 MiB each, using full 24 KiB chunks (except the last)
and 32 KiB receipts with per-chunk fingerprints. Trash holds 32 files/64 MiB and has no automatic
expiration; copy restoration does not preserve source timestamps/permissions. Incomplete unknown
staging/trash data requires outside inspection. The inherited Game Design lock/CAS/no-follow checks
coordinate normal project edits; portable Node path APIs do not sandbox a hostile concurrent OS
owner swapping components between final checks and mutations. Links/hardlinks are refused for writes.

### Sprite actions

Sprite Actions samples local video and splits local/generated image grids; it does not generate action videos or synthesize missing frames. Codec support and finite duration depend on the browser. Floor/edge/background cleanup and endpoint trimming are visual controls, not physical or seamless-loop guarantees. Imported sheets and timing metadata update supported `data/things.json` declarations; runtime integration still needs verification. Late source conflicts retain newly imported files for recovery. See [the workflow and bounds](./user-guide.md#sprite-actions-in-2d-asset-studio).

- Assembled 2D character playback currently covers rig-file data moves, not
  hidden-window recordings of code-only moves. Correction drafts contain checked
  text context, frame/time and a normalized mark; they do not attach rendered
  frame images. Local dial previews do not broadcast to a running game. A saved
  values file takes effect through the game's own integration/reload behavior.
  The workflow refuses unsupported rigs instead of evaluating game code: 96 parts
  and pieces, hierarchy depth 16, 48 moves, 8,000 total keys, a 48 KiB normalized
  reply, 16 pictures/8 MiB/16 million decoded pixels, and 192 composed canvases/
  32 million pixels. Combined dial factors are limited to ±16 and conservative
  posed coordinates to ±100 million; the fit may leave extra margin around a rig.
  At most 24 dial changes can remain unsaved. See [the guide](user-guide.md#assembled-2d-character-moves).

- **Move films** separately records code-only and rig named starts from an
  existing local Web build. This first scope requires Chrome and configured Node.js on a Mac
  daemon; other daemon hosts explicitly refuse capture. It also requires explicit machine-owner consent and a working studio demo contract.
  Cadre does not build source or attest that an existing bundle matches it.
  Local tuning works when that build reads the overlaid `data/values.json`.
  Capture uses the existing owner-access model; the disposable profile is not
  a protected execution sandbox. HTTP requests outside the frozen build are
  blocked and WebSockets disabled, but this is not a general network sandbox.
  Direct native Godot/3D filming and Live propagation are not provided.
  The snapshot ceiling is 4,096 files, 64 MiB per file, 128 MiB total and depth 24;
  symlinks, special files and known credential paths are refused or excluded.
  There are at most 48 moves/128 numeric slots per thing, 24 unsaved values,
  eight cached films, 30 frames/12 MiB per film and 480 pixels per image edge.
  Timings are measured and may exceed the nominal 100 ms cadence under load.
  Source changes invalidate films; restart loses the cache and sweeps abandoned
  capture runs. View navigation cancels capture; loss of the owner status polling
  lease stops native work within five seconds. PNG/receipt staging
  can leave an output on disk if a later write or chat-context check fails.
  The existing filesystem check/use race against a hostile concurrent OS owner
  still applies. See [named move films](user-guide.md#film-named-moves-from-a-web-build).

## Durable sessions and relay archives

- **Local transcripts at rest are plaintext.** Vendor transcripts (`~/.claude`, `~/.codex`) and
  CADRE's local conversation vault (bounded to 512 MiB, oldest-modified pruned first while
  protecting the active file) are stored as plaintext under the OS user's permissions. Local
  encryption at rest is intentionally out of scope because the vendor CLIs themselves write
  plaintext on the same host.
- **Archive mode transitions are one-way and non-retroactive.** Switching a workspace from
  `raw` to `encrypted` does not re-encrypt previously uploaded plaintext chunks; only new chunks
  and epochs are sealed, and mixed archives display a warning banner. Once a workspace is in
  `encrypted` mode or holds any sealed archive, switching back to `raw` is permanently refused
  (`409`). Switching from relay archiving back to **Distributed** stops new uploads and leaves
  existing archives frozen read-only until deleted by their owner or expired by retention.
- **Decommissioned machines leave `partial` archives.** Decommissioning a machine via
  `POST /machines/{id}/decommission` disconnects its uplinks and seals active archives as
  `partial`; any unuploaded tail still sitting only on that machine's disk is not recovered.
- **TOFU key pinning.** Clients pin machine signing keys per relay on first observation
  (`localMachineKeyPins`) and verify both archive unwrap senders and fork target machine keys
  before unboxing or sealing session keys. Daemons similarly pin each workspace's
  `orgRecoveryPublicKey` on first observation (`org-recovery-pins.json`). A legitimate key
  replacement requires clearing the local pin explicitly rather than silently accepting the new
  key. See [Session storage and archives](user-guide.md#session-storage-and-archives).
