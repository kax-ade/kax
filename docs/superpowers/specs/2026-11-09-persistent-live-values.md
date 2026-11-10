# Persist cooperative Live values to their authored source

Status: implementation and verification in progress.

## Source and exact bases

This follow-up starts at core #1608,
`3cae0ee91ef5bdbebe6907cc91628d3e5389b04f`, with plugin #40,
`321c33d3334380407e96a5a5485297b606cde1fc`. It does not add generic engine
adapters or independent pacing evaluation. Protected workspaces and OAuth are
excluded.

The original Gear Zero reference is pinned to `39ae325a`. Its
`src/main/core/game-values.ts`, `src/shared/game-values.ts`,
`src/main/core/game-data-file.ts` and `src/main/core/game-folder-hold.ts` establish
the source file names, 256 KiB ceiling, grouped JSON values, content versions,
literal-only edits and coordination with other game-folder writers. The original
reader is permissive and supports flat groups; this follow-up deliberately offers
only a closed, checked subset.

Current Cadre source establishes narrower constraints:

- `plugins/game-preview/skills/live-controls/assets/live-runtime.mjs` registers
  synchronous, cooperative number/boolean/enum descriptors and applies values in
  memory. It never edits a project file.
- `packages/client/src-tauri/src/game_preview/controls.js` independently copies and
  validates a closed descriptor without invoking accessors.
- `packages/client/src-tauri/src/game_preview/native.rs` retains a per-surface
  request permit across describe and control, and binds results to one attached
  native run.
- `crates/cadred/src/web_preview/router.rs` pins an authorized owner-local
  workspace directory and preserves an immutable served build; source changes
  only mark it stale.
- `crates/cadred/src/environment/json_edit.rs` provides verified byte-preserving
  JSON member splices. Its current general parser permits duplicate members, so
  persistence needs an independent bounded duplicate-key refusal before using it.

## Dependency that must be resolved before implementation

The exact #1608 base has no shared exclusive worktree API. Private
`gear_zero_sync::Router::lock` does not coordinate native writers. The environment
writer explicitly documents that its final comparison/rename can race an
external writer, so it cannot provide the required guarantee.

The reviewed G14 journal/native-exclusion prerequisite #1615, branch `feat/zero-native-exclusion` has
`SessionManager::exclusive_worktree(&Path)` in
`crates/cadre-daemon/src/writer_fence.rs` (audited at
`ccb3ce6ad419953633fe7e73edf35cf0320f52e5`, including fix `207401868`). Its exclusive
guard conflicts with overlapping canonical native writer directories and stays
effective through observed exit. The implementation integrates that exact prerequisite with the exact #1608 head
on a separate dependency branch. Its plugin tree is the reviewed union of #40
and #1615's pinned `5db835830c4309b7a18a3e8f5638b436ab2e2fcf`.
This change uses that shared API, rather than create an independent lock that
existing native writers never acquire.

## Supported source contract

Registration may opt in with a closed source binding containing `path` and
`version`. `path` is exactly `data/values.json` or `public/data/values.json`;
`version` is a cooperative declaration of the lower-case SHA-256 of the authored
file bytes used for the build. It does not independently prove build provenance. The binding is supplied as plain data, copied at registration and exposed
by the fixed native descriptor validator. Old registrations remain valid and
offer temporary controls only.

Only wrapped original groups are supported:

```json
{
  "motion": {
    "name": "Motion",
    "values": {
      "speed": { "value": 120, "min": 0, "max": 400, "step": 1 },
      "grid": true,
      "color": { "value": "green", "choices": ["green", "blue"] }
    }
  }
}
```

Every group/key uses the original lower-case identifier grammar. Runtime ids
must equal `group.key` and fit the existing runtime identifier limit. The source
and runtime must have exactly the same complete value set and types; number
bounds/steps and enum choices must match exactly. String values require explicit
choices. Unknown fields, unknown types, duplicate JSON keys, flat groups,
restart-only entries, out-of-range or off-step values, excessive nesting, bad
UTF-8 and non-finite numbers refuse the entire operation. Optional original
labels/units/notes are bounded, validated data and remain untouched.

Normative limits: 256 KiB of UTF-8; at most64 nonempty groups and64 total
values; group/key identifiers `[a-z][a-z0-9_]{0,63}` with complete runtime id
length at most64. Root fields are group ids only. Group fields are `values` and
optional `name` only. A primitive boolean is allowed; all other entries are
objects with required `value` and optional `name`, `unit`, `note`, `when`,
`min`, `max`, `step`, `choices`. `name`/`unit`/`note` are nonempty, NUL-free
strings at most60/12/300 Unicode scalar values. `when` may only be `live`.
Number entries require all of `min`, `max`, `step` with the exact current runtime
bounds and step rules; boolean entries refuse numeric/choices fields; enum
entries require1–32 unique bounded strings in `choices`, in the same order as
runtime options, and refuse numeric fields. Numeric equality compares parsed
finite f64 values. Negative zero is unsupported for persistence and is refused
before native descriptor serialization and by the source parser. No defaults,
clipping or normalization are applied. Nesting beyond these shapes is refused.
Unsupported source leaves temporary controls available with an explanation;
persistence never falls back to whole-file serialization.

The feature never executes project code to discover values, parses arbitrary
JavaScript/GDScript, creates a missing source file or guesses a binding.

## Explicit save and lifecycle

Applying a Live control remains a temporary runtime action. A separate action
reads the source binding and prepares a bounded preview of current game-reported
values against the authored file. The UI shows the exact relative file and that
saving source requires a future rebuild/reload to establish a new binding.

Saving sends the prepared source version and runtime schema/sequence identity.
A server-owned single-use token binds the exact complete typed value snapshot,
source version, surface/run and plugin generation. Saving commits only that
previewed snapshot after fresh equality with the native descriptor; schema or
sequence equality alone is insufficient.
Native holds the existing per-surface operation permit across a fresh fixed
descriptor read and the daemon save. It refuses changed schema, changed binding,
changed sequence, faulted runtime, detached/replaced surface or a stale token.
The daemon independently validates all source/runtime typed data; it accepts no
arbitrary path, source text or JavaScript from the frame.

The daemon authorizes the pinned root and owning run, acquires shared exclusive
worktree custody, reauthorizes, checks the entire file hash and schema, and splices
only changed value literals. It writes a private same-directory temporary file,
fsyncs it, checks file/parent identity and bytes again, validates the temporary candidate
identity/type/link count/bytes, and replaces the source
relative to retained no-follow directory handles. It refuses symbolic links,
hard links, special files, missing components and oversized files. Immediately before replacement, the operation rewalks every root-relative parent
without following links and requires identities to match the retained handles.
The final authorization/generation/run/cancellation check defines the admission
boundary. The native operation permit and exclusive workspace guard remain
held through replacement/bookkeeping; no global router mutex is held across
filesystem calls. Cancellation after admission may race the committed write.
A successful rename is the commit boundary. Cancellation before admission
refuses the write; cancellation or timeout that races/ follows commit reports
unknown completion. The operation always consumes the token and marks source
stale immediately after rename, even if its reply can no longer be delivered.
It then syncs the parent directory. A post-rename sync failure reports committed
with uncertain durability, not an ordinary precommit failure. The exclusive
guard stays retained by the blocking operation even if its requester times out.

Success records the new content version and marks the existing player stale.
The captured build remains immutable and its already-applied runtime values
remain visible. A no-op preview reports already saved, performs no write, and offers no save
action. Every nonempty save consumes its token regardless of whether the new
version differs. The old source binding cannot save again; a fresh build and
explicit reload must register the new file version. A save failure never causes
an automatic retry, runtime reset, source overwrite or hidden reload. A timeout
reports unknown completion and requires a deliberate source reread.

The shared writer fence coordinates native writer admissions and operations
that acquire `exclusive_worktree`, including other persistence saves. It does
not coordinate current generic filesystem writes, sync/import writers, shells
or external editors. Version checks detect their completed edits; the final
comparison/rename and parent-rewalk/rename windows remain possible races with
nonparticipating writers or directory moves. Document those limits explicitly,
without promising universal managed-writer exclusion, ongoing containment under
uncooperative directory movement, or atomic cross-process compare-and-swap.

## Required evidence

Behavioral tests must demonstrate byte-preserving number/boolean/enum saves,
version conflicts, schema mismatches, duplicate keys, unsupported shapes,
no-follow containment, link/special-file/size refusals, exclusive custody versus
native admission, authorization/cancellation changes, stale run/token rejection,
and ambiguous completion without retry. Include cancellation on either side
of commit, full-preview snapshot mismatch, ancestor movement before final
rewalk, post-rename sync failure and no-op previews. Deliberate actual mutations must make
the corresponding assertions fail before source restoration and a green rerun.

Inspect an actual rendered panel and exercise a cooperative sample against the
real daemon/native surface, including a source save followed by a separately
rebuilt/reloaded sample. Fixture screenshots alone cannot establish source or
native behavior. Run the repository-required suites and lint floors with the
real Go relay and Postgres, retaining exact results and any failures.

Self-review precedes an independent inline Claude pass (fresh Codex fallback if
unavailable). Triage every concrete finding. Publish paired draft PRs only, with
exact cross-linked heads and tested source pins; do not merge or enable
auto-merge. Resource-heavy validation waits for the team's explicit handoff.

Native source queue entries retain the per-surface request permit until their
RPC settles, even if the waiting UI times out. A timeout, disconnected RPC or
daemon unknown-completion reply ends the surface before releasing that permit;
no later host control can change the game during an unobserved save. Definite
precommit refusals preserve ordinary temporary controls. Nonparticipants may
still race the candidate-name verification/rename window; this does not claim
a hostile same-owner filesystem transaction.
