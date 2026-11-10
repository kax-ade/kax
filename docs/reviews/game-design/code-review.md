# G13 implementation review

The implementer reviewed the implementation, tests, integration and rendered dark/light/narrow
screenshots before the independent pass. Claude's inline review process did not return a response
and its owned process was stopped. A fresh inline `codex exec` session received the implementation,
Library/core integration and surrounding contexts. It ran no tools or tests.

## Independent findings and triage

1. **Confirmed and fixed — superseded local cover fallback**
   (`packages/client/src/plugins/gameLibraryBridge.ts`, `cover.get`). If a valid manifest changed
   its project cover ID but the new image could not load, a catch returned the older local cover.
   This contradicted the documented ID-based invalidation. The catch now returns no image; the
   local bytes remain retained. A new test used an actual missing project image and observed the
   old cover before the fix, then `null` afterwards. Missing/invalid/mismatched manifests still
   retain local covers as intended.

No other concrete findings were reported in that inline artifact. A fresh supplemental Codex
session reviewed the final cover fix and the game/notes draft baseline and retained-image warning
changes below, including their regression tests. It reported no further concrete defects visible.
This is a text review, not an assertion about callers or runtime behavior outside its artifact.

## Additional implementer findings

- **Fixed**: a retained chapter draft tracked only title/body, so changing the manifest notes path
  to another matching document could redirect its save. Notes now require their original game ID
  and notes path as well as chapter text; values require their original game ID and fingerprint.
  Refresh/continued typing retain these baselines; explicitly rebasing adopts the displayed target.
  Real-file and DOM regression tests failed before the fix and pass afterwards.
- **Fixed**: one damaged retained upload or a retained directory over quota prevented loading the
  complete editor and could turn an unrelated successful save into a reported failure. Snapshot
  reads now return an upload warning and leave notes, values and metadata editable. Attachments
  continue to refuse the damaged/over-quota directory. Attached valid images can be read without
  enumerating unrelated retained images. Real-file tests verify retained bytes are unchanged.
- **Fixed**: malformed/future design field shapes could throw while constructing the identity
  form. Snapshot reads now report a metadata warning, preserve raw metadata and display it without
  constructing an editable form; other pages remain available. Red-first store/DOM tests cover
  string/object language shapes, malformed leaderboard entries and a future design version.

Five deliberate safeguard mutations were detected: removing chapter conflict, trusted write
permission, relative path confinement, manifest version conflict or image-width protection each
made its focused test fail. Restoring the implementation returned the complete plugin suite green.
The initial parser/store and Library coherence tests also observed assertion failures before their
implementations were supplied.

The final narrow independent review of the malformed-metadata guard raised one additional
finding: **unknown design keys would be dropped after the read filter**. **Rejected against the
source**: the filter validates only known editable fields; `metadata()` merges submitted fields
with `{...manifest.design, version: 1, ...input.patch.design}`, preserving unknown design keys.
Leaderboard edits likewise merge unknown fields by stable ID. The narrow review artifact omitted
that already-reviewed save method, which explains the premise. An additional real-file regression
test confirms a known-field save preserves nested unknown design and leaderboard fields.

A final fresh inline Codex pass reviewed the complete core diff, authored native test, scenario
and browser tests, plus native result-unwrapping and IPC/client call context. It reported no
further concrete defects visible. The first real native run exposed an authored-test error: it treated the internal dispatch value
as the direct client result, overlooking the outer generic-router `{ok, value/error}` reply wrapper.
The test now checks/unwraps that actual envelope and checks a service refusal's `ok: false`;
disabled-plugin admission still rejects through the outer router. This was a test-contract error,
not a product change. Runtime verification remains a separate recorded check.


A final UI draft audit found and fixed four refresh/removal cases: selected images now keep the
original manifest version; removed-reference captions stay copyable; removed custom chapter drafts
stay in the sidebar; and metadata drafts stay copyable if saved metadata becomes unsupported. All
four regressions observed red before the fixes and green afterwards. Fresh inline Codex reviews of
the first pair and the final combined diff/full view context reported no concrete defects visible.
The final plugin suite has 43 passing cases.

The runtime pass also corrected a second test-only setup error: the initial temporary path used
macOS's `/var` spelling while project registration returned its canonical path. The filesystem
write gate matches the registered textual grant before resolving links. The test now uses the
returned project path; the native route then passes without any product/auth policy change.

A fresh inline Codex review of the corrected native test raised four assertion-coverage findings:

- **Partly accepted**: check the traversal refusal's reason. The suggested `no-workspace` policy
  metadata was rejected: `game: "../"` is refused by the plugin's relative-path validator after
  the authorized workspace is selected, and transport failures reject rather than returning the
  service envelope. The test now asserts the real safe-relative-path error message.
- **Accepted**: assert externally added chapter text in both returned saved and tool-read snapshots,
  as well as on disk. These assertions now cover snapshot consistency.
- **Accepted**: check persisted localized names/design fields, unknown manifest fields, changed
  manifest fingerprint and the tool read's complete manifest, rather than title alone.
- **Partly accepted**: make disabled-plugin rejection specific to `PluginClient`'s deliberate generic
  `PLUGIN_CALL_FAILED_MESSAGE`. The request for underlying denial metadata was rejected because
  that client intentionally discards the daemon error's message; the public contract has no such
  metadata. Lower-level admission coverage exists in the native router suite.

All four were triaged against the supplied implementation. They tightened a test, with no product
change; the focused actual-daemon test remains green.
