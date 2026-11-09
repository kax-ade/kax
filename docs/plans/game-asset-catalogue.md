# G22 game asset requirements and usage catalogue

Original implementation from read-only `gear-zero-desktop@39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`
`docs/product/assets-plugins.md`, `docs/toolbox-plugins.md`, and the Assets feature-map row.
Stacks on G13. Existing studios remain the image/model editors; Game Design gains a Game Assets
contribution backed by the same generic Node service, trusted workspace, filesystem checks and
cooperative per-game lock. No new protocol, server, paid provider or inference path.

## Files and adopted projects

`data/things.json` and `data/needs.json` accept arrays or version 1 objects containing `things`/
`needs` arrays. Rows have stable unique IDs, optional name/group/kind/description/file/references,
explicit placeholder/final booleans and an optional make instruction. A thing may instead bind a
file through its `look.file`; code looks are placeholders. Unknown object/row fields and existing
container shape are preserved. Unsupported, ambiguous or malformed files are reported and remain
untouched. An absent source is created only by explicit Add. `assets.json` accepts a version 1
`assets` array of `{path, description}` objects, preserving unknown fields; unsupported adopted
formats are read-only. No runtime schema or game code is rewritten implicitly.

Only declared `final: true` or `state: final` settles a row. Missing is determined by a missing
bound file, placeholder by an explicit marker/code look, made by an existing regular bound file.
Declared Final is separate from availability and always excluded from make drafts. Descriptions,
references, group, kind, make choice and final/placeholder declarations are editable by whole-file
fingerprint CAS plus original game identity; unrelated data is retained. A changed source keeps
the user's draft for compare/rebase/discard. Rebase cannot cross game identities. A folder
switch retains the current view/drafts until the candidate snapshot loads completely; successful
refresh and folder switch revoke cached previews. Preview chunks must keep their version, total
and MIME stable. No cross-file transaction is claimed.

## Files, evidence and provenance

A bounded, link-refusing walk shelves `assets/` and `public/assets/`, excluding sidecars/license
notices. Kind/search/group/state/used filters are explicit. Bounded UTF-8 source scanning records
literal path references, including dot/parent-relative source paths and glTF resources; used means
reference evidence, never proof of runtime integration.
If any source is unreadable, unsupported or over a limit, unreferenced files are unknown rather
than definitely unused. Things/needs bindings are shown separately from code evidence.

An explicit Record baseline writes `.cadre/asset-catalogue.json` with game identity and file hashes.
Only comparison with this persisted baseline labels files New or Changed; initial files are
untracked. Files' mtime and named code references are evidence, no chat/build authorship is invented.
Read never writes. Paginated immutable short-lived snapshots bound generic-bridge envelopes.

## Actions

References show safe project paths and shared Game Design reference captions. Add to chat and
selected-row Make requests carry paths/kind/description/source/fingerprint information into an
unsent draft in the bound session. No request is automatically sent. Project-only instances offer
copyable request text until opened from a chat. Existing composer text and pending seeds are kept.
A bulk request excludes Final, retains explicit make instructions and says paid/upload/generation
steps need the person's separate consent; no job, quote, inference or paid submission is invoked.

An explicit computer file import streams bounded chunks to a per-game staging receipt, then
exclusively publishes at most 4 MiB under `assets/imported/`; never overwrites, executes, extracts,
uploads or marks a requirement integrated. Abandoned staging is retained for explicit discard.
Only files under that import prefix can be trashed, after confirmation and fingerprint verification,
into bounded `.cadre/asset-trash/` storage with a receipt. Restore publishes exclusively and refuses
an occupied path. No automatic row rewrites follow import/trash. Every mutation checks write access,
original game identity, regular files, bounds, hardlinks and the shared lock.

## Validation and review

Write red-first real-file tests for shape/unknown preservation, identity/source conflicts, explicit
Final, usage unknown on incomplete scans, provenance baseline, traversal/links/hardlinks, import
chunk/size/quota/order failures and trash/restore conflicts. DOM tests verify dirty drafts survive
refresh, explicit make preview excludes Final and Add to chat never calls a send method. Core host
checks verify bound-context unsent composer append, role/scope refusal and studio entry links.
Run full plugin/client/TS/Go and required lint floors; native/build/browser work uses coordinator
slots. Inspect rendered dark/light/narrow screenshots and test actual daemon service routing with a
fresh CLI when its native window is available. Independent review precedes commits/PRs, with every
finding triaged. Never merge or update the coordinator's tracker.

Portable Node component-swap/final-check races remain as documented for G13. Locks coordinate
cooperating edits only, and snapshots are per-file. Limits are visible, not silent omissions.

## Concrete limits and failure behavior

The stable identity is the trusted daemon workspace + selected relative game root + current
`.cadre-game.json` ID. Snapshot tokens are bound to that root/ID, expire after 120 seconds, and
retain at most four immutable snapshots, two rows/files per page and 60 KiB per response. Draft
insertion reauthorizes the exact connection, viewer, session, workspace and enabled contribution
after rebuilding selected data through the daemon. Quoted JSON is limited to 24,000 characters;
pending composer seeds are appended up to 48,000 characters. No send method is used. Make selects
requirements only, excludes explicit Final, and rejects file-only selections. Files remain quoteable.

IDs are mandatory, ASCII alphanumeric/underscore/hyphen, at most 80 characters; sources hold at
most 128 rows. Duplicate JSON keys, IDs/asset paths, unsafe integers, future versions, conflicting
file/look.file and final:false/state:final declarations refuse edits. Unbound rows are missing;
explicit placeholders/code looks take precedence over file availability; Final remains independent.
All path fields use the shared root confinement and reject absolute/traversal/backslash/colon/NUL
and empty/dot components. Paths are literal (no URI decoding); case and Unicode equivalence follow
the underlying filesystem. No portable case-normalization or hostile OS-owner sandbox is claimed.

Scans cap depth at 12, each walk at 2,048 entries, assets at 512 files/4 MiB per file/64 MiB total,
and source text at 512 files/128 KiB each/4 MiB total. Supported code/data under public/ is scanned;
public/assets/ is shelved as assets. Positive literal references remain evidence on partial scans;
negative references become unknown. Reads are bounded synchronous operations, without an async
cancellation promise. Warnings and original contents remain available. SHA-256 baselines use CAS
and current game ID; explicit Record replaces the baseline. Deleted paths disappear from the file
shelf, retain their prior baseline entry until the next Record, and return as unchanged/new/changed
according to that retained fingerprint. No cross-file snapshot transaction is claimed.

Requirement references are fingerprinted independently of the 32-reference shelf, with at most
128 unique reference reads / 64 MiB per snapshot. An unreadable or over-budget reference
refuses a selected request and surfaces a warning.

Imports require ordered 24 KiB parts (only the final part may be smaller), at most 256 parts,
at most 4 MiB per file, two retained import receipts (8 MiB data),
and exclusive hash-prefixed destination names. Receipts are bounded to 32 KiB and persist each
accepted part’s size and SHA-256, checked again before publication. Collision refuses and retains staging. Trash retains
at most 32 entries/64 MiB; receipts bind ID, game ID, path, size and SHA-256. Actual retained bytes,
regular files and hardlinks are checked, rather than trusting receipt quota claims. Restore refuses
occupied paths or changed payloads. Retention has no automatic expiration, upload or deletion.
Receipts are local integrity checks, not cryptographic authentication against the authorized OS owner.

The inherited write lock is acquired once per mutation, fails immediately with owner information,
and recovers only a verified stopped local owner. Fingerprint checks remain necessary for external
writers. File replacement uses bounded no-follow descriptor reads, temporary files, fsync and CAS;
new files publish exclusively. Trash writes its receipt before moving bytes, restore publishes before
removing retained bytes. Interrupted operations retain data: complete receipts may be discarded or
restored explicitly; unknown/incomplete parts need inspection outside the editor and are never
recursively removed. Metadata permissions/timestamps are not preserved by byte-copy restoration.
Portable component swaps and the last check/mutation race remain residual local-filesystem limits.
