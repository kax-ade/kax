# Live controls and native writer prerequisite integration

This integration preserves exact core parents #1608
`3cae0ee91ef5bdbebe6907cc91628d3e5389b04f` and #1615
`ccb3ce6ad419953633fe7e73edf35cf0320f52e5`. It prepares the shared
`SessionManager::exclusive_worktree` API for a separate persistent-values change.
It does not implement persistence itself.

The plugin merge is `370186cf321cfd785213b0d5d1fde1555613bdca`, with exact
parents #40 `321c33d3334380407e96a5a5485297b606cde1fc` and #1615's pin
`5db835830c4309b7a18a3e8f5638b436ab2e2fcf`. An object-level check of all465
tracked files proves that its committed tree is the exact blob/mode-preserving
union of both parents, without deleting or changing any existing plugin file.

Core conflict resolutions retain both sets of documentation, package/lock
dependencies, plugin manifests, bridges/cleanup callbacks, frame entries and
scenario targets. The native bundled store count becomes27; the result assertion
that compares against the actual roster stays dynamic. Scenario roster entries
remain alphabetical. Cargo retains both `httparse` and `libc` dependencies.

The implementer reviewed these resolutions and the complete merged host,
manifest and frame configurations. An inline Claude review timed out after45s.
A fresh inline Codex fallback reviewed those concrete patches/configurations and
returned no specific defects. This review ran no tools or tests and covers only
the supplied artifact. No findings were silently discarded.

Checks completed before the integration commit:

- Plugin Game Preview runtime/view36 passed; Game Build model/view9 passed;
  Game Ideas model/view15 passed.
- Built the task's own protocol/crypto/transport/adapter outputs, then full client
  TypeScript build check passed.
- Both repository/index whitespace checks passed; plugin exact-tree union check
  passed. The first union-check script compared different metadata formats and
  falsely rejected every file; the corrected check compares mode and object id.

Initial local checks ran before all local package outputs/links existed and
reported missing modules. Rebuilding own outputs and completing own aliases
resolved those setup failures. A pnpm invocation attempted a supply-chain audit
and failed at registry access before building; direct local build tools were
used instead. No dependency installation or borrowed package mutation occurred.

Native, full-workspace, Postgres and browser validation are pending the team's
resource handoff. These focused checks are not a full integration validation.
Do not publish this integration as fully checked before recording those runs.

## Broad-suite correction before publication

The first full real-relay Rust run caught a merge-resolution mistake: the
bundled-manifest test sorts actual plugin IDs, but its merged expected list
placed Game Preview before Game Build/Game Ideas. The expected entries are now
alphabetical. A fresh inline Codex pass found no concrete defect in this
correction, and the actual bundled-manifest regression passed after the fix.
The unpublished merge was reconstructed with its same exact ordered parents;
no parent head or plugin blob changed. The initial focused review missed this
ordering defect, so its clean verdict was not a full integration claim.
