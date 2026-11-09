# Authored game-save export evidence

This change adds tests and documentation, with no product-runtime changes. The
published game owns its save keys, checkpoints, Continue and New Game behavior.
Cadre preserves authored browser-save code in a portable export. It does not add a
save adapter, cloud service, or capture native-preview progress.

## Source and artifact custody

- Core base: `81cefc9acbf7048b289429a1b8aec4ac04365b4d` (touch-controls PR #1641).
- Plugin gitlink: `b143925158101e968b72e66096b92b36a8bfc20f`; unchanged here.
- Gear Zero source audit: `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`,
  `docs/gear-zero.md:391`, `src/main/core/game-notes-prompts.ts:54`, and
  `src/main/preview.ts:476`. Published games author their own saves; native preview
  uses a nonpersistent Electron partition. Cadre's temporary native preview agrees
  with that isolation. No proprietary source was copied into this fixture.

`authored_save_browser_artifact_uses_exact_review_download` creates an original
checkpoint game and calls the real owner-authorized `export.review` and
`export.chunk` service for static and slim exports, including declarative touch
controls. It checks the downloaded ZIP length and SHA, extracts those exact bytes,
checks authored HTML preservation, and verifies that the source game is unchanged.
The browser test requires its unique private artifact directory explicitly and
checks ZIP, extracted-file and eight producer-source hashes before serving it.
Missing evidence or a mismatch in these eight recorded source files fails; it is
never silently skipped. Other dependencies are not fingerprinted, so rebuild the
producer after any other relevant implementation or dependency change.

## Browser persistence proof

All four combinations of static/slim and Chromium/WebKit pass. Each uses a disk
profile and a complete browser-context/process close and reopen, without
`storageState` import or save restoration scripts. It reaches checkpoint 2, resumes
it using Continue after restart, proves a different HTTP origin has no save, resets
only its own key with New Game, preserves another game's key, and restarts again to
prove the reset persisted. Four 390×844 screenshots show the resumed fixture and
were inspected for readable controls and clipping: [static Chromium](static-chromium.png),
[slim Chromium](slim-chromium.png), [static WebKit](static-webkit.png), and
[slim WebKit](slim-webkit.png). The final four-case run passed in 7.3 seconds.

The test was falsified: removing the fixture's actual `localStorage.setItem`, then
regenerating native artifacts, made both Chromium static/slim cases fail at resumed
Continue. Restoring the write and regenerating artifacts made all four pass. The
fixture explicitly handles read/write errors; this is evidence for its authored
checkpoint implementation, not a universal browser-save guarantee.

## Validation and limits

- Real-relay Rust workspace: 5,319 passed, 0 failed, 51 ignored across 171 suites.
  The full run preceded final test-only artifact-custody and cleanup fixes; focused
  export tests (34/34), fresh CLI compilation and all-target/all-feature cadred
  Clippy passed afterward. The final TypeScript lint, strict standalone typing
  and documentation-link checks also passed.
- Full non-client TypeScript/plugin and actual-Postgres Go tests passed.
- Full client retry: 8,231 passed, 32 skipped across 572 files. The initial run had
  one unchanged ShellPanel polling timing assertion fail; that file then passed
  5/5 and the complete client retry passed. This initial failure is retained.
- Full TypeScript, Go and Rust lint; full typecheck; production client build; doc
  links; and strict standalone typing of the two Playwright files passed.
- Setup failures were resolved before those successful checks: missing adapter
  build output, then overlapping plugin rebuilding during a production build.
  The production build was repeated sequentially. A final rustfmt wrapping change
  was applied before the focused verification.

The broad GUI sweep was omitted because the change is tests/documentation only;
the actual exported fixture was rendered and exercised in both browser engines.
Physical phones, Safari eviction policy, storage quota, private browsing, Godot
`user://`/IndexedDB persistence, arbitrary games and cross-device migration remain
unverified. No packaged-app or physical-phone certification is claimed. Interactive
development desktop and daemon processes were preserved throughout.

## Independent review and triage

Self-review preceded an inline Claude CLI attempt, which timed out after 45s.
A fresh Codex CLI session then reviewed the complete inline artifact without file
or tool access. A second fresh pass reviewed the custody changes. Three findings
were confirmed and fixed: predictable artifact-directory collisions/symlink
exposure, cleanup failure preventing other resources from closing, and retaining
an incomplete artifact after producer failure. A final delivery pass identified
two documentation overclaims: reporting the final browser run while it was still
pending, and implying all producer dependencies were fingerprinted. Both were
confirmed: the final run now passes 4/4, and this document explicitly limits the
fingerprint to eight files. No finding was discarded. Final focused native/browser
verification passed after the code fixes. The independent review
is limited to the supplied text; it does not claim to have run tests.

## Reproduce the native browser proof

From this worktree, run the producer with output visible:

```sh
cargo test --manifest-path crates/Cargo.toml -p cadred --lib --locked \
  authored_save_browser_artifact_uses_exact_review_download -- --nocapture
```

Copy its `CADRE_AUTHORED_SAVES_ARTIFACT=...` path, then run:

```sh
CADRE_AUTHORED_SAVES_ARTIFACT=<printed-private-directory> \
  pnpm --filter @cadre/client exec playwright test \
  --config playwright.authored-saves.config.ts
```

Install Playwright Chromium and WebKit first if absent. The generated artifacts
and browser profiles are disposable. Tests always delete browser profiles; the
complete native artifact remains available for inspection until its caller removes
it. An edit to one of the eight recorded source files intentionally invalidates
the artifact; edits to other dependencies require the caller to rebuild it.
