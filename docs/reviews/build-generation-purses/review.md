# Native build purse review and validation

## Independent review

Design self-review completed. Claude review was attempted and failed with HTTP 503;
a fresh Codex session reviewed the inline design and returned no defects. This is a
text-only independent pass, not execution evidence.

A second fresh Codex session reviewed the native implementation and host boundary.
Its ranked findings were triaged against source:

1. **Confirmed P1 — canonical build session shadowed.** `GenerationScope.session`
   referred to the invoking chat, shadowing the durable purse session. Added an exact
   `build:<run>` quote assertion, observed it fail (`chat-one` versus `build:<uuid>`)
   in `native_build_workers_share_one_finite_non_text_purse_and_never_take_chat_funds`,
   then renamed that context field to `invoking_session`. Response fields now resolve
   to the durable purse session. The red run compiled successfully and ran one test,
   which failed specifically at the new assertion. The focused funding checks passed 2/2 and generation checks passed 15/15 after restoration. A subsequent fresh Codex pass reviewed the corrected scope field and found no additional defect in that change.
2. **Rejected P2 — alleged relay generation regression.** The pre-existing
   `gear_zero_assets.rs::answer_with_phase` rejects relay connections and non-macOS
   platforms at entry with `LOCAL_MAC_REQUIRED`, before the new scope adapter runs.
   Ordinary relay allowances, revocation and job polling were already unsupported;
   adding native build membership does not remove a supported relay path. This does
   not claim a broader hostile-host or remote security boundary.

The finished dependency-conflict resolutions, host/plugin UI and corrected scope code
received another fresh Codex inline review. It reported only the same relay claim;
a context follow-up supplied the existing entry guard from both parents and the
reviewer explicitly retracted it. No other concrete defect was reported. Self-review
also removed a duplicate Game Ideas entry introduced while combining scenario
rosters. Both parent plugin/features remain in the union; the actual generated schema
contains 632 definitions.

## Verification status

Only completed checks will be reported as passed. Fake HTTP and synthetic native
turns avoid paid inference. Preserve the interactive desktop/daemon pair.

- Legacy chat journal key/uncertain-hold compatibility: one test passed.
- Host allowance descriptor validation: six tests passed.
- Native canonical-build-session assertion: intentionally red before P1 fix.
- Earlier harness failures were caused by mutating a `/var` root after its filesystem
  authorizer captured it; the mutation was removed. Actual funding uses canonical
  roots. A missing-session error ordering regression was restored before P1 rerun.
- An initial host Vitest invocation accidentally used default global setup and began
  an own-target Cargo build; only that owned process tree was stopped and its
  regenerable target removed. Subsequent host-only runs explicitly disable setup.
- A deleted experimental component test mixed React versions across package contexts.
  Render behavior is verified through the actual plugin iframe browser flow instead.

- Host + plugin-roster focused tests: 10 passed.
- Whole-workspace typecheck: passed.
- ESLint: passed.
- Go gofmt + staticcheck: passed.
- Documentation links: all 390 Markdown files checked, no broken local links.
- Fresh plugin package build: passed.
- Actual plugin iframe browser checks: 2 passed at light 1440px and dark 430px;
  build target/mandatory quote, selector freeze, generation, separate second-build
  and chat balances, revoke, retained receipt and narrow overflow asserted.
  Confirmation and panel PNGs were visually inspected. The generic confirmation
  description was then corrected to name the generation budget instead of only chat.
  Initial temporary runner setup failures (CJS import and /tmp cwd) were corrected;
  those did not execute product cases or native processes.

- Production client build: passed, including all bundled plugin packages.
- All non-client TypeScript/plugin suites: passed (`pnpm -r` excluding client/API).
- Full Go suite against real local Postgres: passed with `GOFLAGS=-count=1`.
  Object-store round trips were not opted into.
- Host machine-identity quote guard falsification: removing it produced one failed
  target-swap case (five others passed); restored source passed all six cases.
- Shared Cargo cache initially reused APIs/generated artifacts from another tree.
  Cleaning only affected local workspace packages rebuilt the correct source; this
  was a cache failure, not a source workaround. Native funding tests passed 2/2;
  all 15 generation tests passed, including canonical build session, two workers
  racing the last ten coins, no chat fallback, original-purse refund once and
  stop/disable during a paused price read.

## Published draft plugin

Plugin draft: Gear-for-games/gear-cadre-plugins#74, head
`9828688d33f4923f83fc43a33d70f26bceac03c4`, base `feat/toolbox-execution`.
This merge commit contains both explicit reviewed plugin parents, #72 and #73,
and the 0.3.0 Gear Zero Assets change. No registry publication or paid request.

## Broad client follow-up

The complete client run at source `8d6d259c` finished 8,431 passed, 33 skipped and
one failed assertion: `PluginConfirmDialog.test.tsx` still expected the old chat-only
heading. Updated that assertion to the intentional generic generation heading and
added an exact named-budget/account description check. No product code changed.
The focused confirmation/host/roster rerun passed 25/25. A fresh Codex inline pass reviewed this exact test/evidence correction with the component and translation context and returned no defects. The complete client repeat follows.

Two initial client runner attempts were stopped after detecting incorrect worker
configuration: pnpm appended flags to the trailing Node command, then Vitest's
configured fork pool overrode maxWorkers. Only owned process descendants were stopped.
The final command explicitly uses `--poolOptions.forks.maxForks=2` and
`--poolOptions.forks.minForks=1`; actual process inspection confirmed two worker
children. These aborted attempts are not reported as completed suites.
The separate native-preview Node suite passed 11/11.
