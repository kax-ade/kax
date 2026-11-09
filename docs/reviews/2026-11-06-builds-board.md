# Partial G16 Builds board: review and validation

Built on Cadre G15 `d553e2800daecbd1de6e89edbcb8a1bbfba81711` and plugin G15
`5db835830c4309b7a18a3e8f5638b436ab2e2fcf`, with read-only Gear Zero reference audit at
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2d`. Plugin commit
`74892f23061853769dc12d0e78db12792c99aeb8` is pinned in the host change.

Actual project sessions, child sessions, held turns and repository history use existing selectors
and controller readers, scoped to the saved snapshot project. Scores, merge/result claims, judge
and capture provenance are supplemental external reports and explicitly unverified. G14 execution,
trusted judge/capture readers and native preview handoff remain unavailable. G16 is partial.

Self-review covered report/schema bounds, provenance, score eligibility, scope/CAS/authority,
backup remapping, historical state, unavailable data, media lifecycle and unsent draft behavior.
Independent review first attempted Claude CLI; it returned HTTP503/no available accounts. A fresh
Codex CLI session then reviewed the completed diff and new source inline without filesystem/tools.
Its finding list is limited to supplied material; it ran no tests.

Every finding was triaged:

1. Pending plugin gitlink would break clean-checkout board export: confirmed packaging dependency,
   resolved by committing the plugin and pinning the exact commit above.
2. Report replacement during async draft setup: confirmed. The host calls a freshness callback
   after project registration and immediately before committing the draft. It rechecks account,
   connection and occupied draft after the callback. A deletion-during-setup regression rejects
   without committing a draft.
3. Weakest-first chose action8 instead of weaker frame6 when both met floor6: confirmed. Follow-up
   now uses the minimum frame/action score independently from below-floor failures. Regression covers
   that exact case.

Self-review also fixed ambiguous cross-category score ids, backwards reading order and omission of
an older explicitly selected chat from the bounded picker. Historical/unusable scores are labeled
as excluded from current judgement; failed browser media decode has an explicit error.

Validation on the completed behavior:

- 20 plugin tests and 18 focused host/actual-selector tests pass. Removing parse eligibility,
  selected-chat retention, weakest-first minimum or draft-freshness callback makes the corresponding
  regression fail. Each mutation was restored and the tests rerun green. A second fresh inline
  Codex review of the fixes found no specific remaining defect in the supplied material.
- Full client typecheck (`node scripts/tsc.mjs --noEmit`) and full ESLint pass. Plugin package build
  passes; doc-link checker reports 317 Markdown files with no broken links before this record.
- Four focused Playwright Chromium cases pass after the review fixes. The new flow uses seeded
  sessions through the actual selector pipeline and a declared repository reply fixture, imports
  explicit unverified reports, decodes generated PNG bytes and plays generated WebM bytes, checks
  provenance, actual child/turn/commit views and confirmation before unsent draft creation. It
  asserts no spawn/input command was sent. [Board screenshot](./builds-board/board-dark.png) and
  [evidence screenshot](./builds-board/evidence-dark.png) were inspected. These synthetic media prove
  rendering only and make no gameplay/native evidence claim.
- Full client suite with fresh own native binary: 8,195 passing, 33 skipped, one failure in
  `src/store/wire-arrival.e2e.test.ts` (`reports frames per event-loop turn`: fewer than 40 titled
  lifecycle frames within 55 seconds). Isolated rerun repeats 1 failure/1 pass. The binary identifies
  unchanged native base `d553e2800`; no Rust/Go files change in G16. This failure remains unresolved;
  neither run is claimed green. Logs: `/tmp/cadre-g16-full-client.log` and
  `/tmp/cadre-g16-wire-rerun.log` on the implementation machine.
- Full Playwright with two workers: 1,073 passing, 23 failed, 4 skipped, 37 not run. Production-entry
  failures exposed an implementation-worktree setup gap: its client `dist/` had not been built.
  Built the final production client with `node node_modules/vite/bin/vite.js build` (10.46 seconds),
  then reran every failed file, including their blocked serial cases: 67 passing, 1 skipped,
  zero failed. Scenario failures also passed on this rerun. The separate timing project passed
  (11.1 ms/title frame versus 30 ms ceiling). This is a broad run plus corrected reruns, not a
  claim that the initial full command was green. Logs: `/tmp/cadre-g16-full-browser.log`,
  `/tmp/cadre-g16-browser-rerun.log`, `/tmp/cadre-g16-browser-timing.log`.
- Local-only runner configs disabled repeated global setup after the worktree's own binary and
  plugin packages were built, and allowed the external dependency symlink for the Vite server.
  They are removed before handoff. The native binary recency comparison printed no stale Rust
  source. Browser reruns used the final built app; no production services were contacted.

The parent session independently recorded broad native/Go/TS/lint success on the exact G15 base.
Those baseline checks do not prove the final G16 host tree. No production endpoint or credentials
were used. Draft PRs stay unmerged; auto-merge is disabled. The primary checkout and shared dev pair
were not changed.
