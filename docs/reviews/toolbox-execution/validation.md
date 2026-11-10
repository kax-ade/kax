# Toolbox execution validation and review

All provider requests in this work use local fakes. No production inference, production account writes, OAuth registration, registry publication, merge or auto-merge was performed. The desktop development pair was preserved.

## Independent review and triage

The implementer reviewed the source and diff first. A Claude inline review timed out after 45 seconds without output. A fresh Codex CLI session then reviewed the pasted implementation, surrounding contracts and regression tests, with filesystem/tool access prohibited. Its five findings were all confirmed:

1. **Gear Zero account admission race:** review preceded a durable IndexedDB await. Submission now pins the reviewed environment and supplies `expectedAccountId`, checked within native admission before reservation or uploads.
2. **Native subscription identity:** readiness now returns a digest of account metadata plus an account label. The actual worker handshake checks the expected digest before starting an image turn.
3. **Copy recovery:** a deterministic destination is flushed before staging or file effects. Interrupted copies keep that path and require inspection; the UI does not claim an interrupted destination is complete. Snapshot/receipt failures cannot cause silent replay.
4. **Capability response budget:** native discovery refuses a response over 56,000 serialized bytes without truncating advertised schemas. Execution history pages four bounded summaries at a time.
5. **Long error persistence:** uncertain dispatch diagnostics are truncated to the receipt store's 512-character bound.

The fresh follow-up review confirmed those fixes and reported three further defects, also confirmed: one top-level plus 16 array assets could exceed the host's 16-asset limit; cross-instance copy updates could lose recovery records; delayed history responses could replace a newly loaded game's history. The native summary now caps the combined list, IndexedDB merges copy records within the write transaction while preserving snapshot identities and rejecting conflicts, and the view validates game/request tickets before applying history. Native, real IndexedDB browser, and delayed-view regressions cover these cases. A final focused pass then found same-source copy double admission across host instances. This ninth finding was confirmed: copy admission now makes an exclusive claim inside the IndexedDB write transaction before staging, and the real browser regression expects one successful claim and one refusal. No finding was discarded. The targeted fresh Codex follow-up returned `[]` for the pasted claim implementation and surrounding flow. Separate fresh passes returned `[]` for the final fixture/test corrections, the final custody string-comparison lint correction, and the packaged-service module correction found by the full client run. These are text reviews, not runtime evidence.

A fresh validation-only review compared the final record against the observed summaries and mutation failure, and returned `[]`.

## Completed focused checks

- Host Toolbox orchestration and catalogue bridge: 25 passed.
- Game Design Toolbox service/model/view: 28 passed, including delayed history after loading another game.
- Asset Studio real child-process IPC: four passed, including hash mismatch before project mutation, correct hash import preserving the original file, and provider revision reporting.
- Eight focused Chromium execution/Toolbox/shelves cases passed in 23.1 seconds, including real IndexedDB concurrent same-source exclusivity, distinct-source merge and stale snapshot preservation. Wide and narrow renders were visually inspected: [native execution](screenshots/native-execution.png), [narrow execution](screenshots/narrow-execution.png). The focused browser config omitted Cargo setup because all providers were fake; exact-tree native/full suite verification is separate.
- Client TypeScript check and focused ESLint: passed on the final fixture/test corrections.
- Documentation links: 343 Markdown files checked, no broken local links.
- Restored final daemon library: 1,283 passed, 23 existing ignored. The new subscription/account/discovery/asset-count regressions pass in that run.
- Exact-tree CLI and local Go relay builds passed; no Rust source was newer than the copied CLI when checked.
- Complete Rust workspace with the real local Go relay: 5,271 passed, zero failed, 50 existing ignored across 171 suites. Full Rust/Tauri format and Clippy checks passed after replacing two owned-value comparisons with explicit string comparisons; the affected custody regression passed again.
- Complete ESLint, Go `gofmt`/`staticcheck`, and final documentation link checks passed.
- Complete non-client workspace tests passed: 1,626 Vitest cases passed with 18 existing skips; 786 Node cases passed with zero failures/skips. Protocol Go and the API's `go test -count=1 ./...` passed against local Postgres (server 50.231s, registry 13.359s). Object-store round trips were not enabled.
- The actual built `game-design/dist/service/toolbox-operations.mjs` matches the source SHA-256 `f8362b249f14a0873c04ee8f62ca2422250688dcd442d4906553a12922955ce8`; both real-daemon Game Design/catalogue regressions passed after the packaging correction.
- Whole-workspace typechecking and production builds passed, serialized with workspace concurrency one. The Vite build emitted its existing large-chunk advisory.
- Corrected complete client run: 570 files passed; 8,278 cases passed, 32 existing skipped, zero failed (275.84 seconds, two forks, exact-tree CLI and complete rebuilt plugin packages).
- Complete normal Playwright suite: 1,163 passed, five existing skipped, zero failed (1,168 total, 12.4 minutes, four workers). It used normal global setup with the exact-tree CLI and current complete plugin packages. The final isolated roster timing measured 11.5ms per title frame against a 30ms ceiling.

The complete floor uses these commands, with Node 22, an isolated local Postgres `DATABASE_URL`, two Go/Cargo build workers, and a freshly built local Go relay:

```sh
CADRE_GO_RELAY_BIN=/tmp/cadre-g23-relay cargo test --manifest-path crates/Cargo.toml --workspace --locked --no-fail-fast
pnpm --filter '!@cadre/client' -r --workspace-concurrency=1 test
CADRE_TEST_BINARY=/tmp/cadre-g23-final-cadre CADRE_PLUGIN_PACKAGES=reuse pnpm --filter @cadre/client test --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1
CADRE_TEST_BINARY=/tmp/cadre-g23-final-cadre CADRE_PLUGIN_PACKAGES=reuse CADRE_E2E_PORT=3193 pnpm --filter @cadre/client test:e2e --workers=4 --reporter=line --output=/tmp/cadre-g23-browser-full-results
pnpm -r --workspace-concurrency=1 typecheck
pnpm -r --workspace-concurrency=1 build
pnpm lint
pnpm lint:go
pnpm lint:rust
pnpm check:doc-links
```

## Falsification and attempted checks

Removing each existing saved-source, local-multiview hash, native custody and operation-routing guard made its regression fail; restored checks passed. Removing the Studio import hash guard likewise produced exit 1, then all four real IPC tests passed after restoration. Removing each new native subscription/account/discovery-budget/asset-count guard produced exit 101; the restored full daemon suite passed. Removing the delayed-history scope/ticket gate produced exit 1; the restored 28 Toolbox cases passed.

Removing the exclusive same-source copy-claim gate made the actual browser IndexedDB regression fail with two fulfilled claims instead of one fulfillment and one rejection (exit 1, no browser crash). Exact source restoration was verified with Git, and the restored browser regression passed in 4.9 seconds using normal global setup and the exact-tree CLI.

A direct Node command omitted the package's `--import tsx` loader and failed on an existing TypeScript parameter property; the corrected package-equivalent command passed all 27 cases. One earlier temporary Vitest config inherited global setup and attempted an unintended local Cargo build; it was replaced with a config that directly clears global setup. A shared Cargo target initially reused stale cross-worktree protocol artifacts; refreshing this worktree's Rust source freshness and rebuilding resolved that attempt. The first Playwright command used a variadic project argument incorrectly; the corrected CLI selected the specs. The first browser run found a fixture origin read before scenario projects existed, fixed by deriving origin lazily from the bound call identity. An import assertion needed to await the completed UI action, and API decline/reapproval needed a reload to respect the existing gesture-refusal cooldown. Their corrected focused run passed all eight cases. The first full Rust lint found two `cmp_owned` diagnostics in the new custody check; explicit string comparisons fixed them without suppressions, followed by the successful full lint and custody test. These failed attempts are not counted as successful verification.

The first complete client run had 8,276 passed, 32 existing skipped and two failures: both real-daemon Game Design/catalogue services exited at startup. The core package builder's finite service file list omitted `toolbox-operations.mjs` even though the plugin's package file list included it. Adding that module, rebuilding actual packages and comparing its bytes to source fixed both daemon tests (two passed in 3.03 seconds). The complete client run is repeated after that correction.

## Validation boundary

All planned local checks completed. Test doubles establish contracts and callback handling; vendor quality and real charged-generation success remain unverified. No registry publication, merge or auto-merge was performed. The isolated worktree is retained because its PRs remain open drafts.
