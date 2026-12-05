# Reviewed cloud source updates

Source audit: Gear Zero Desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`,
`cloud-update.ts`, `cloud-source.ts`, `game-values.ts` and their conformance cases.
This is an independent Rust implementation of the observed behavior.

Cadre currently has explicit local/cloud overwrite operations and retained recovery
code. This follow-up adds a separate Merge cloud changes action to Sync. Help and
Arcade do not acquire this action. OAuth and protected workspaces stay excluded.

The daemon freezes the current local files, the folder's pinned base version and
the current cloud version. It validates source manifests and file hashes, and
reuses the existing confirmed exclusion-rule protocol. Nothing is uploaded or
published. Changes made on only one side are retained; concurrent text changes
are joined with bounded `git merge-file` calls. Concurrent tuning-value changes
are joined by typed value when one side changed only values, preserving other
metadata. Binary, deletion and structural conflicts require an explicit choice.
References missing from a newer cloud snapshot remain local.

Preparation and conflict choices only change private operation snapshots. A
separate reviewed Apply action names the local folder, account, game, base/head
and file counts. Application rechecks authority, the cloud head, the frozen
review revision and local bytes. Conditional journalled writes reject local
edits and preserve recovery data. Neither the user's Git index nor history is
used as a scratch area. An interrupted write must be recovered before continuing.

The last applied merge retains its before/after snapshots. Explicit Undo uses
the same conditional write/recovery path and restores the prior base/head; files
edited since the merge are refused rather than overwritten. A later successful
upload retires the undo affordance. Uncertain remote writes are not relevant:
this workflow performs authenticated reads and local writes only.

Verification covers actual three-way text/value merging, binary/delete/path
conflicts, exclusions/references, stale local/cloud/account/review refusal,
conditional apply/undo and interruption recovery. GUI cases exercise the built
Sync frame and host bridge and inspect wide/narrow screenshots. Independent
review follows author review; all findings are checked against source.
