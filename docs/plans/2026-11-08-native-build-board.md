# Native execution facts in Builds

G16 extends the reviewed G14 execution core #1636 at
`c5680c84de963288cd525d40f81fbaab1ab5d206`, plugin #61 at
`def24c602432060b5b21bf83f259d285222d6a0c`, with the complete existing board deltas from
core #1611 `338424b0ac7cff932294edeec7fe06b0f51cafec` and plugin #42
`74892f23061853769dc12d0e78db12792c99aeb8`. Initial merges preserve both editor/service
contributions, package exports, distribution files, tests and documentation. Review includes the
combined change rather than only conflict resolution. Source audit uses Gear Zero desktop
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`.

The daemon adds a read-only `run.report`, available to the existing execution service/editor.
It returns bounded validated execution state, a matching custody projection, exact frozen-command
bundle facts, required-part integration and recorded landing facts. It never starts native work,
checks, merges or landing. Initial service initialization retains G14's existing interrupted-state
reconciliation. A bounded double collect rejects changed record/custody revisions, runtime or
admission mismatches and cross-store closure/accounting publication gaps. Custody joins include
operation, owner, conversation, canonical root, immutable request SHA256 and original limits.
The custody clock supplies spendable milliseconds; the browser starts no accounting clock.

Complete bounded retained records are projected before any presentation clipping. Check results
use the existing latest-result-per-check/SHA predicate and additionally bind command digests to
serialized frozen check definitions. Required parts, running/settling tasks, integration, configured
command bundles, retained first/latest passing revisions and actual landing remain orthogonal.
A closed phase never manufactures success. Integration identity means the last recorded integration
checkpoint, not the currently playing build or proof that mutable external tools are unchanged.

The board uses its saved snapshot only to request an already registered project. Trusted current
local connection, account, machine, enabled contribution and daemon canonical-root/local-owner
checks establish authority. A fixed host reader targets only the execution service and only
`run.list`/`run.report`; frame parameters cannot select paths, owner or service routing. The native
run picker is explicit, UUID ordered, complete or unavailable, and does not infer snapshot/run
association or run chronology. Absent, denied, older, malformed or busy readers show unavailable.
Monotone refresh tokens and latched identity invalidation cover overlapping refreshes, A→B→A,
reconnect and failed refresh; stale native state is cleared.

A deterministic morning view exports observed facts with an observed timestamp. It invents no run
start date, judge/visual/gameplay score, preview identity, phone result or automatic spending
permission. External imports continue through the original unverified-report parser and cannot
become native authority. Owner execution controls remain in Run Game Build and its existing host
confirmation flow. Protected workspaces and OAuth remain excluded.

The source/design pass received an independent fresh inline Codex review after Claude was
unavailable. All eight findings were accepted and resolved in this contract: host authority,
join consistency, refresh generations, check definition binding, orthogonal states, bounds before
projection, complete list/selection semantics, and journal-sourced accounting. Implementation and
test artifacts will receive another independent pass; every finding will be source-triaged.

Implementation review used a fresh independent inline Codex session (Claude unavailable in the
preceding G14 checks). Its three findings were source-triaged: aggregate library transport overflow
was rejected because `IndexedBuildRepository.update` checks the complete serialized library against
4 MiB within the transaction, before persistence; two report/parser findings were confirmed and
fixed. Integration now searches backward for the last completed checkpoint, preserving it while a
newer turn is unfinished. The browser rejects superseded/misrouted check references and contradictory
passing flags; this validates reply consistency without granting execution/completion authority.
Regression tests cover each confirmed defect. Long native identities wrap within narrow boards.

The fixes review identified two additional whole-reply validation gaps, both accepted: omitted
versions could hide evidence, and jointly changed fact/evidence hashes were not bound to the frozen
request. The parser now requires exactly the Rust projection's complete retained commit set and one
consistent definition per configured check. Before accepting any report, the fixed host recomputes
SHA256 over the explicit Rust-serialized check fields and rejects mismatches. This is a data
consistency check, not permission to execute or spend. Synthetic fixtures use the actual frozen
check digest; focused tests cover positive acceptance and changed-request/hash rejection.

The final independent pass reported the fixture digest as SHA256("data"). This was rejected on
measured byte evidence: the frozen JSON is
`{"id":"smoke","title":"Smoke","program":"/usr/bin/true","args":[],"timeoutMs":1000}`;
its digest is `3a6ebaf24cbccb11b35e819df1e8b90eda4225dae7d1db15be94d85a47eed53f`,
whereas SHA256("data") is `3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7`.
The actual WebCrypto positive check and forged-definition regression pass; a Rust regression asserts
the same frozen field digest. No unresolved independent findings remain at this point.

The export sandbox follow-up declares the existing `downloads` capability on Game Build. The host
continues to emit only `allow-scripts allow-downloads` and never `allow-same-origin`. An independent
fresh inline Codex review of the exact permission/sandbox/export change found no visible defect.
The browser regression waits for and inspects the actual downloaded Morning text.

Native validation completed with a freshly built real Go relay: full Rust workspace 5,350 passed,
zero failed and 51 ignored; 36 execution tests, console-process policy, workspace/Tauri formatting
and all-feature Clippy with warnings denied passed. The copied final CLI is SHA256
`c415e023d5753b1ad0b91c54771c130fe93cd4795171cfb3fbd51fa46cabec4a`; actual source
recency comparison found no newer Rust source. Full standard client validation passed 8,213 tests
across 565 files with 32 explicit skips. The first run's sole failure was the temporary focused-test
TypeScript config sitting outside tsconfig's include; moving it to `.mjs` was followed by the
complete standard rerun. Browser discovery lists 1,143 tests in 215 files without starting Chromium.

Focused Chromium passed all eight relevant cases, including the new native board in wide dark and
narrow light layouts, external-report PNG/WebM playback, existing authoring/storage and execution
editors. Actual native Morning downloads and content were checked. Removing the declared download
capability made the regression fail at `page.waitForEvent("download")`; source and package manifests
were restored and both native cases passed again. Both screenshots were visually inspected and
are kept in the [render review](../reviews/2026-11-09-native-build-board.md). The temporary Vite
was stopped before explicitly returning the shared browser lease.
