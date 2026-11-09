# G12 game library validation

Current root integration: [November 9 review and corrections](./integration-2026-11-09.md).
The author checks below describe the original handoff and are not fresh integration results.

Original implementation; reference product documentation only at
`gear-zero-desktop@39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`. Core is stacked on G11
`145908d8e45473866f1f4d379c9b796f4faf6e7a`; plugin starts at
`e4ffff5e8085e38a7bf885358d8197b05192c6d2`; current plugin head is
`fa75f71d3c89e63f9aa1b87f50e363e5add99a3f` ([plugin PR35](https://github.com/Gear-for-games/gear-cadre-plugins/pull/35)).

## Completed checks

- Host actions/controller: **28 passed** (`/tmp/zero-library-actions-12.log`), using
  real temporary filesystem fixtures for all four starters, adoption, exclusive writes,
  identity, failures, recovery, metadata isolation and cancellation. Native inspection
  is an explicit fixture double in this suite.
- Plugin model/view: **9 passed** (`/tmp/zero-library-plugin-tests-5.log`).
- Protocol: **594 passed** plus Go conformance (`/tmp/zero-library-protocol-tests-2.log`).
- Every workspace typecheck, including Go vet: passed
  (`/tmp/zero-library-all-typecheck.log`); latest client typecheck also passed.
- ESLint and Go gofmt/staticcheck passed (`/tmp/zero-library-eslint-9.log`,
  `/tmp/zero-library-go-lint.log`).
- Browser: **5 passed** with one worker (`/tmp/zero-library-browser-6.log`): four
  feature cases and the configured roster preflight. Real host bridge/frame, IndexedDB,
  Web Locks, uploaded cover decoding/display and unsent draft preparation. Filesystem,
  native inspection and directory picker are explicit scenario doubles. Original Web 2D
  and WebGL 3D starter output actually draws in Chromium; 2D pointer placement checked.
  An additional focused recovery UI case passed after the dismissal change
  (`/tmp/zero-library-browser-recovery-2.log`), retaining every partial directory/file.
- Thirteen targeted mutations failed as expected and source was restored:
  [results](./mutations.json). Additional regressions observed four failures for invalid
  kinds/final metadata failure, then two for recovery replacement/prototype IDs before fixes
  (`/tmp/zero-library-review-regressions-red.log`,
  `/tmp/zero-library-review2-regressions-red.log`). Omitting explicit recovery dismissal
  also failed its regression (`/tmp/zero-library-dismiss-mutation-red.log`). A targeted
  machine-routing mutation failed the new inspection routing case; its one-worker
  corrected file passes 58 cases (`/tmp/zero-library-routing-green.log`).
- Native protocol generation succeeded from the current tree (682 types). Protocol Rust
  tests passed **189** cases across unit/integration suites; native scanner **4**, owner
  gate **1**, linked-worktree read-only root resolution **1**, bundled plugin tests **166**
  passed (`/tmp/zero-library-native-{protocol,scanner,owner,linked-root,plugins}.log`).
  Removing the inspection owner gate and first-pass incomplete flag each failed the
  corresponding assertion; restored scanner/owner checks passed afterward.
- Focused Clippy passed with `-D warnings` for `cadre-protocol`, `cadre-daemon-support`
  and `cadred`, all targets/features (`/tmp/zero-library-native-clippy.log`). Workspace
  and desktop-shell rustfmt checks passed.

- Full Go suite initially passed every package except registry manifest validation; after
  fixing icon vocabulary, the complete rerun exited zero (registry 9.229s, other successful
  packages cached), `/tmp/zero-library-go-all-2.log`.
- Broad non-client TS/plugins passed with transport checked separately
  (`/tmp/zero-library-ts-plugins-3.log`, `/tmp/zero-library-transport-rerun.log`:
  388 passed, 11 skipped). Earlier broad runs retained an Unreal fixture timeout
  (13/13 green standalone) and a Node 22 real node-datachannel ICE timing failure
  (1 failed, 4 unhandled rejections); no unrelated source was changed.

## Rendered artifacts

Read and checked after rebuilding the actual plugin frame: [dark](./dark.png),
[light](./light.png), [narrow](./narrow.png), [folder review](./review.png),
[game card](./card.png), [recovery notice](./recovery.png). Light/dark use host tokens; narrow view has no horizontal overflow.

## Independent review

Self-reviewed first. Claude was unavailable (503/no accounts); fresh Codex sessions reviewed
complete artifacts inline, with no filesystem/tool access. Every finding is recorded in
[design triage](./spec-triage.md) and [implementation triage](./implementation-triage.md).
The final native pass also covered regenerated Rust and root-resolution extraction and
found no further visible defects. The cover MIME finding was rejected against the bridge's actual frame-facing conversion;
the already-dispatched registration rollback demand was rejected with its user-visible
limitation documented. Confirmed issues were fixed and checked with failing regressions.

## Current CLI and client suite

Built the current CLI after restoring both native mutations, copied it to
`/tmp/cadre-g12-focused`, and compared all Rust/Cargo inputs against it: none newer.
The complete client suite passed **562 files, 8,203 cases with 33 skipped**, in **51.74s**
(`/tmp/zero-library-client-all.log`) against that binary with two workers, portable
Node 22.23.4 and current plugin packages. No Cargo ran during that suite. The shared
Cargo target was released to the root agent immediately after copying the fresh CLI.

Final documentation links passed across 316 Markdown files. Temporary test configs
were removed before commit.


The full Rust workspace suite and full workspace/desktop-shell Clippy were deliberately
omitted under the root agent's bounded shared-target handoff; focused native checks above
cover this change's packages. No paid inference, Godot runtime/gameplay, S3 archive round trip, or complete GUI e2e suite
was exercised. Folder trust is per-operation trust of the whole displayed scope, not a
content-signature sandbox; normal Send/tool approvals remain in force. Existing filesystem
check-then-use symlink races are not fixed by this feature.
