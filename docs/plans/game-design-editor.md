# G13 game design editor

Original implementation against behavior documented in the read-only reference
`gear-zero-desktop@39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`, especially
`docs/product/projects.md`, `docs/conversation-coordinator.md` (the game's notes),
and `docs/agent/feature-map.md` (Design). No reference implementation is copied.
Core stacks on G12 `56328d7d8`; plugin stacks on `fa75f71d`.

## Workflow and data

The optional project/session-scoped Game Design plugin opens from the existing plugin
picker. A session uses its own cwd. A parent repository can select a relative game
folder; the service independently bounds every path below its authorized workspace.
The folder must have a valid `.cadre-game.json` from Ideas or Game Library. Opening
reads only; Save is explicit. A relative-folder selector is kept as view state, never
as authority. Reopen reads actual files, not a browser draft presented as saved data.

- The editor shows existing level-two NOTES chapters plus empty suggested chapters.
  A section edit carries its original game ID, notes path and text. Save rereads the latest whole document,
  refuses if that section changed, and replaces that section only. Unrelated external
  chapters, unknown headings, preamble, line endings and project Rules remain intact.
  Headings inside fenced code are not chapters; duplicate headings refuse ambiguous
  edits. Empty suggested sections are created only when explicitly saved. The file
  named by the manifest's relative `notes` field is used. User cancellation writes
  nothing. Dirty text survives refresh/conflict and has an explicit discard action.
- Metadata reuses the manifest title and references. Optional `names`, `cover` and
  versioned `design` data hold localized names, genre, art direction, target languages
  and localized leaderboard plans. Unknown manifest/design keys and stable identity,
  origin, notes path and engine survive edits. Each metadata save uses the last-read
  file fingerprint and refuses external changes. Invalid/unsupported input is shown
  without destructive normalization. Leaderboard IDs/names/order/run-or-total/bounds
  are validated and duplicate IDs refused. These are authoring plans; no publication,
  score submission, automatic translation or runtime code rewrite happens.
- `data/values.json` is edited as JSON, with scalar value controls where possible.
  Unknown fields stay intact. Each save requires the last-read fingerprint, validates
  bounded JSON, retains its original game identity and refuses external changes. Creating an absent file is explicit.
  This edits project data; live application depends on the game's existing code and
  is not a claim of the G18 runtime contract.
- PNG/JPEG/WebP cover/reference uploads are bounded (512 KiB each, bounded dimensions,
  at most 24 references). Bytes become real exclusive project files under
  `references/cadre-design/`, keyed by content hash. The manifest points at the file.
  Existing Ideas references are reused. Caption edits/reordering/removal change only
  manifest entries; image files stay. A failed/interrupted attachment leaves a
  discoverable unlinked upload, shown with an explicit reuse action. Nothing deletes
  user images. A cover is a project file, shared with the library and readable by an
  agent; no generation or paid calls are involved.
- Library cards resolve the current project title and cover. Explicit local library
  display-name overrides remain independent, resettable with Use game name. Legacy
  names are conservatively preserved as overrides; new entries follow project title.
  A local library cover chosen after a project cover wins until that project cover
  changes; Reset cover returns to the project cover. Missing/invalid project metadata
  does not erase retained entries or local covers. Language targets and names have one
  file-backed representation in the game manifest.
- The plugin declares a read-only `read_design` agent tool returning actual notes,
  values, manifest design and source file paths. Ordinary file-reading agents see the
  same edits. The optional skill explains these files and keeps project-owned
  instructions authoritative. No CLAUDE.md, AGENTS.md, README, engine config, Git
  configuration or project build scripts are written; no inference starts on Save.

## Service and authority

Use Cadre's existing supervised Node-service contract: manifest methods declare read
or write, native admission resolves workspace and current role before dispatch, and
backend writes check `can_write` again. No new wire/domain/native router is needed.
Core adds package/frame/service build integration, bundled rosters, library manifest
presentation and a scenario harness; it does not add a competing filesystem runtime.

The service ignores caller-supplied absolute workspaces. Only its daemon-provided root
and a bounded relative game subpath select files. Read limits apply before allocation.
Reject symlinked components/final files, hardlinked write targets, special files,
absolute/traversing/NUL/drive paths, unexpected image formats and oversized payloads.
Use O_NOFOLLOW where supported, exclusive temporary files and atomic replacement.
Writes are synchronous within the child and use an exclusive per-game plugin lock;
concurrent plugin writers refuse rather than wait indefinitely. A stale lock is
reported with its path; no unverified lock owner or unknown file is removed.

Immediately before replacement, recheck the source fingerprint and file identity.
This detects completed external edits and serializes cooperating plugin writers. An
uncooperative process can still race after that final check; the existing Node/path
API does not provide cross-process conditional replacement or directory-handle
custody. Document that narrow residual race and never claim a transactional sandbox.
A dispatched bounded write can finish after a frame disconnects; stale UI results
are fenced by generation/context, and no automatic cleanup rolls files back.

## Verification and review

Write assertion-based red-first tests for section isolation/fences/duplicates/conflict,
metadata/unknown-key identity preservation, values conflict, read-only refusal,
path/link bounds, real image files, interrupted upload discovery/reuse and library
name/cover coherence. Exercise the actual service over IPC in temporary workspaces;
exercise native generic-router admission when a serialized Cargo window is assigned.
Use real browser host/frame interactions with explicitly identified filesystem/native
scenario doubles, plus a real-daemon service round trip. Inspect dark/light/narrow,
section-conflict, metadata and reference-board screenshots. Run appropriate broader
TS/plugin/client/type/lint/doc checks, coordinate real Postgres and broad-browser
slots, and use only an own freshly built CLI after an assigned Cargo window.

Self-review first, then Claude independent review (fresh inline Codex fallback if
unavailable); triage every finding. Falsify safeguards and restore green results.
Record exact failures/skips and external/runtime limits in `docs/reviews/game-design`.
Open separate stacked core/plugin PRs after review. No merge or auto-merge; the root
agent owns tracker updates, shared Cargo/generation/DB/browser scheduling and the
interactive development pair. Do not edit generated agent instruction files.
