# G12: game library and safe folder adoption

Reference behavior was read from gear-zero-desktop product documentation at
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`; all implementation and starters here are original.

A machine-scoped bundled Game Library plugin stores titles, order, pin state, covers,
unlisted entries and the default games directory in host IndexedDB, partitioned by
connection, machine and viewer. Rename changes only this title. Unlist retains the entry,
files and history; inspecting the same canonical folder restores it. The on-disk
`.cadre-game.json` retains G11's stable game ID and extends its origin to starter/adopted.

Picking and inspecting a folder writes nothing. A read-only owner-only native
`project.inspect` resolves the actual project registration root through the very same
VCS detection path as `project.add`, including linked worktrees and Perforce. It reports
selected-folder and immediate-child game candidates, engine/build markers, nested
repositories, configuration directories and incomplete scans. Scans are bounded and do
not follow directory symlinks. Detection never installs dependencies, invokes project
scripts, initializes Git or launches an agent. External Git/Perforce detection commands
are the existing registry's read probes.

The review screen distinguishes the selected game/build root from the registration root,
shows every file to create **inside the selected game/build root**, and repositories discovered (including incomplete scan status),
and requires explicit per-operation trust of the entire displayed project scope for project instructions/settings/hooks before adoption or
opening a chat. A changed inspection must be reviewed again. This is folder trust (including changes made later by its authors), not a file-content signature or a new execution sandbox; normal Send and tool approvals remain responsible for agent execution. Trust is not persisted or inherited by another viewer. An incomplete scan explicitly describes the unenumerated scope the user is trusting. Existing games acquire only
an exclusively-created manifest and, if absent, NOTES.md; conflicting/invalid manifests
are refused. Existing content, Git state and nested repositories are never overwritten,
moved, removed, converted or executed. A partial write is recorded in a durable library operation record, retained and reported with its
path; retry re-inspects and recognizes a valid manifest. Starter manifests are written last; an interrupted creation without its manifest never becomes a listed game. Later development may replace template filenames while retaining the manifest identity. Duplicate IDs in distinct canonical folders, or a listed path whose manifest disappeared/changed identity, are refused. There is no automatic repair or destructive cleanup.

Four starters (Godot 4 2D/3D, browser 2D/3D) create a new UUID-suffixed directory beneath
the chosen default directory. All files use exclusive creation. Native ownership gates arbitrary inspection; the existing FS authorizer gates every write. The existing filesystem check-then-use symlink race is a platform limitation, not claimed to be fixed by this feature. Original templates are
self-contained and require no download. Creation previews its exact file list, then keeps
any partial folder on failure. New games and adopted games are listed before opening a
chat; no model inference occurs. Open prepares the normal unsent draft, preserves an
existing unsent draft, rechecks the inspected registration root, and requires Send.

Metadata updates use IndexedDB transactions and revision checks; filesystem mutations
hold a host-origin Web Lock across windows. Frame/viewer/context invalidation cancels host
operations and prevents stale results from creating a draft in another scope. A project-registration
command already sent by an authorized Open can complete after the frame closes; that non-destructive
registration is retained, while draft writes remain fenced. Covers are bounded
image uploads or deterministic CSS artwork. Search matches titles and paths; pinning and
explicit move controls are keyboard-accessible.

Validation will include temporary filesystem integration fixtures for all four starters,
read-only inspection, existing and nested repositories, config trust, stale previews,
exclusive conflicts, partial failure, restored identity, metadata CAS and unsent drafts;
GUI screenshots and browser feature workflows; mutation checks; self-review and fresh
independent inline review before commits/PRs. Root owns merges and the desktop dev pair.
