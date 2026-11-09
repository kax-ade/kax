# G27 validation record

These checks apply to the uncommitted G27 implementation on core base
`68040724ff4bbae4101b12ebeda42571602fea3c` and plugin base
`3168a9896fe342d614b4890f27243255df059503`. Draft publication must record the exact
final commit and plugin gitlink separately. A source or fixture double proves only its
bounded contract; no fake-server/browser scenario claims real Blender or native durability.

Completed after review fixes:

- Focused host: 43 passed across save feed, save actions, cards and the shared Blender
  bridge. Cases cover original chat, no Send, explicit separate actions, missing receipt,
  changed outcome inspection, permission revoke/regain, initial errors, binding settlement
  ordering and lost acknowledgement. `/tmp/cadre-blender-save-cards-host-fixed.log`.
- Studio: 72 passed across model actions, viewer reload, Blender tools/editors/programs.
  Missing result closure, changed inspection and missing Blender recovery are included.
  `/tmp/cadre-blender-save-cards-plugin-tests-fixed.log`.
- Game Design model actions: 32 passed, including exact export/intent journal correlation
  and rejection of an incomplete correlation pair before mutation.
  `/tmp/cadre-blender-save-cards-game-journal-tests.log`.
- Nonclient/non-API workspace suite: final sequential pnpm run passed. Existing intentional
  skips remain explicit in its output. API and client are checked separately, so this is
  not described as a single all-package run.
  `/tmp/cadre-blender-save-cards-nonclient-final.log`.
- Full API suite passed with real dedicated Postgres at port 15440. Optional object-store
  round trips retain their own credential gates. `/tmp/cadre-blender-save-cards-go-full.log`.
- Client TypeScript, repository ESLint, Go gofmt/staticcheck and documentation links passed.
  Logs use the same `/tmp/cadre-blender-save-cards-` prefix.
- Removing the host outcome-fingerprint comparison made the post-import inspection test
  fail; source was restored and all focused host checks passed afterward.
  `/tmp/cadre-blender-save-cards-outcome-inspection-red.log`.
- Final focused native run: 60 passed and three explicitly gated real-Blender cases ignored.
  The separately invoked official Blender 5.2.1 retained-save/router test passed: a durable
  original-chat save event survived restart, and export produced 1,756 bytes with SHA-256
  `647b481c4894cd8d2aca6284fa0738077ee3095fd015f456136f9c1a46b8fc6a`.
  It also refused missing-source export while preserving custody reopen, and verified no
  background backups. Logs: `native-focused-fixed.log` and `native-real-router.log` under
  the common prefix. This is a real background Blender process, not physical GUI interaction.
- Restored native rerun after all final mutants: 60 passed, three explicitly gated cases
  ignored. `native-restored-focused.log` records the restored code; workspace rustfmt
  also passed before the full floors.
- Final native guard mutations each made their authored regression fail: removing the
  closure tombstone admitted restore after an editor-write failure; removing the journal
  intent UUID comparison admitted an earlier identical attempt; removing the native
  inspection comparison admitted closure after imported integrity changed. Every mutation
  was restored in `finally`. JSON and failure logs use `native-mutants`/`native-mutant-*`.
- Earlier exact original-chat host/native guard mutations also failed as expected; the final
  native regression and mutation evidence above supersedes those earlier checks.

Material failed attempts and remedies:

- The earlier broader studio run cancelled eight cases because a stale history continuation
  started a save-feed request after the model-selection lifetime changed. The continuation
  guard was fixed; final broader studio run has zero failures/cancellations.
- The first nonclient run stopped because this fresh worktree lacked the nested UI Studio
  dependency tree. Added only an ignored local symlink to the existing installed dependency
  tree, then the complete rerun passed. No broad install was run. The original log was
  overwritten by that retry; `/tmp/cadre-blender-save-cards-nonclient-first-attempt.txt`
  preserves the material failure/remedy, not a complete original transcript.
- One newly authored host test initially used an unavailable Testing Library convenience
  function; corrected its event dispatch. Another plugin test omitted fields required by
  the existing receipt renderer; corrected the test fixture. Final runs above include both.
- ESLint identified an unused initial paging counter assignment; removed the assignment and
  reran repository lint successfully.
- The first final native compile loaded generated protocol artifacts from another worktree
  (unexpected `skill`/`agent_skills` fields). While holding the shared Cargo lease, cleaned
  only `cadre-protocol`, then the exact-source compile and all focused native tests passed.
  Original diagnostics remain in `native-focused-shared-protocol-cache.log`.

- Production plugin build and Vite frontend build passed. The dedicated new save-card Chromium
  cases passed 3/3, and four production screenshots were copied before later runs and SHA-256
  recorded in `/tmp/cadre-blender-save-cards-production-captures/sha256.json`:
  cards 390 `8aa2827e59854aa7680141034151f0ddfe69b3b9fc11817853043893397b0cab`, cards 1280
  `489404712ae7446628a283223a3a2a1fe02cd8b7a84374102028d33c2c562cc4`, review 390
  `a2f3fca7f29d0815b08dd92dbbdb64914c9efc5f6e1b59e3c5be79ef4e5bbb90`, review 1280
  `f3dcb3094b1da1f70119e0901ae991d1d47dd4a16074eaeda1ee27089a8af302`. A broader focused
  Chromium attempt had 7/9 pass; two inherited authoring cases were affected by low-memory
  browser starvation (177 MiB low-water) and an older fixture lacking the new saves method.
  The fixture now returns one valid retained row after editor open; typecheck passed afterward.
  This correction was source-only and requires a final focused rerun when browser memory is available.
- Production WebKit and canonical full Chromium suites remain pending; no result is implied.

Still required before draft publication: full Rust workspace and Tauri floors, fresh immutable CLI with exact input manifest, production frontend/plugin
build, full client suite, production Chromium/WebKit focused save-card checks and visual
inspection, canonical Chromium run plus isolated timing check. These are queued for the
shared native/browser leases; no result is implied here while they remain pending.
