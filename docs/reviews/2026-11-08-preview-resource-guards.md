# Native preview resource guard review

Base: `3cae0ee91ef5bdbebe6907cc91628d3e5389b04f` (#1608). Scope is document console output bounded before game code, native responsiveness supervision independent of UI traffic and daemon renewal, and pressure admission from the actual desktop host physical footprint. Per-view CPU, JavaScript heap, renderer PID containment, worker diagnostics and browser-internal diagnostic quotas remain unresolved. No renderer process is guessed or killed; no Chromium dependency is introduced.

## Independent source review

Self-review was followed by fresh Codex inline source reviews after Claude returned503 “No available accounts” during the companion lifecycle review. Reviewers were told that native compilation and WebKit probes were pending; they received only inline source and ran no tests. Their final source pass reported no concrete remaining defects within that supplied scope. This is source evidence, not proof of native execution.

Confirmed and fixed findings:

1. All-frame initialization originally kept separate console budgets, while the native watchdog read the top frame. Same-origin children now use the immutable top document recorder; children unable to reach it forward no native entries. CSP already denies child document sources, but transient frames do not get independent native-output budgets.
2. A dynamic `Set.has()` call allowed prototype mutation to re-enable native `trace` stack output. Method kinds are fixed during initialization. A non-extensible, null-prototype facade also removes access to inherited raw native console methods.
3. `try_acquire` could skip every watchdog sample under successful UI traffic. The watchdog queues fairly behind the current transaction; new UI requests cannot steal its next turn.
4. Starting supervision only after document load left first-script infinite loops waiting for the loading deadline. The timer now starts before creation/loading completes and probes once the native child exists.
5. Browser-generated uncaught exceptions and rejected promises bypass console wrappers. Captured intrinsic `preventDefault` suppresses their default native output without reading thrown values; both paths increment the same bounded counters. Browser-internal and worker diagnostics remain outside the claimed scope.
6. Tokio's burst catch-up polls could reset flood history with sub250ms samples. The timer sleeps after the previous sample, and policy ignores too-close samples without changing counters/history.
7. A five-second upper sample interval allowed individually successful slow transactions to clear flood history. The upper interval cutoff was removed; native policy regressions cover both catch-up polls and six-second sample intervals.

## Verification status

Six JavaScript VM regressions pass, covering200,000 calls, bounded argument text, hostile getters/JSON/prototype mutation, shared child budgets, inaccessible-top refusal, and uncaught exception/rejection cancellation. Removing the shared budget, native prototype protection, fixed method kinds or default-output suppression each failed an actual test; restoration passed. ESLint, Rust formatting and repository documentation links pass.

Native execution is now verified: full desktop156/156, preview-specific12/12 including actual physical-footprint growth, and all ten actual WebKit probe modes. Full Rust workspace5242 passed/50 ignored across171 suites against the real Go relay, supported Node22 full TS/plugin run (client8136 passed/32 skipped; editor137 passed/1 skipped), full Go against real Postgres, all three lint floors and documentation links pass. The first TS run failed to launch the editor because its dependency link was absent; restoring this checkout's own link to the exact base dependencies made the full rerun pass. No borrowed dependency target was changed.

Reload remains explicit. Static stop reasons use the existing native-error event and never include a bearer URL or arbitrary project error. Host pressure thresholds are4GiB admission and6GiB stop; these measure the host process only, not a WebKit renderer's footprint.

## Native policy execution

The actual macOS desktop test binary passes12/12 preview tests, including the physical-footprint growth check (a real32MiB touched allocation must grow the OS physical footprint by at least16MiB), four guard policies and existing input/navigation/teardown policies. Four independent policy mutations each failed an actual assertion: clearing flood history on catch-up samples, restoring the five-second cutoff, disabling4GiB admission, and disabling flood thresholds. Restoring the intended source passes12/12 again. The first mutation command mistakenly requested a library target in this binary-only package; that command failure was discarded and preserved separately, not counted as falsification evidence.

A fresh exact-branch CLI and native WebKit example were built and copied outside the shared target before execution. The actual probe results are recorded below.

All nine actual WebKit probe modes pass: baseline rendering/input/navigation/isolation/game-only PNG; Live controls; unattended console flood; console flood with continuous UI requests; transient child-frame flood; delayed infinite loop; first-script infinite loop; daemon loss; and window close. Floods stop through native supervision without requiring a UI game request; first-script hang stops before the original load deadline. Guard stops remove the actual child surface while the main host still answers within2sec. The first-script fixture requires failure within6sec and the liveness stop reason. Baseline game PNG was visually inspected (the game-only green320×240 output, no host chrome). The disabled-watchdog mutation and restored confirmation are recorded below.

Disabling the independent native watchdog made the actual unattended WebKit flood probe fail: the actual child surface remained after its12sec assertion deadline. The process was rebuilt after restoring the launch, and the same actual flood probe passed. Source restoration is verified. One inline review accidentally captured the temporary disabled launch while falsification was running; it correctly reported that missing watchdog. That finding applies to the temporary mutation, not the restored implementation. Its artifact/log are preserved; a fresh final review was requested only after all mutations were terminal, with an explicit restored-launch assertion.

## Final finding and teardown fixture triage

Confirmed independent finding8: `document.open()` and the implicit open in `write`/`writeln` remove Window error listeners while preserving guard globals. Both a VM regression (`defaultPrevented` false instead of true) and the actual WebKit document-replacement/error-flood probe failed before the fix. The guard now immutably blocks destructive methods on Document/HTMLDocument/XMLDocument prototypes, covering direct prototype calls and newly created same-realm documents. Six VM tests pass, and the rebuilt actual WebKit reproduction passes. The compatibility restriction is documented. A fresh final inline fix review found no specific defects; its native follow-up result was still pending when reviewed, so the actual result is recorded separately here.

A daemon-loss repeat failed the fixture's immediate native-child check. A bounded final close poll alone did not resolve it; the initial main-loop-race hypothesis was insufficient. Source triage found that the daemon-loss loop treated any observation error as stopped, including legitimate semaphore contention with the independent watchdog. It now waits for actual native child disappearance within its original80×100ms deadline, sends no game requests while waiting, and retains final observe-rejection and native-manager-absence assertions. Fresh independent inline review found no defects in that fixture correction. Both failed attempts are preserved; no production teardown fix is claimed.

The final complete ten-mode WebKit run includes document replacement, baseline, Live controls, all three other flood modes, both hangs, daemon loss and window close. The earlier disabled-watchdog actual assertion failure and restored green probe remain separate falsification evidence. Full dual-clippy and formatting passed again after the last Rust fixture correction. Reviewers only saw inline artifacts and ran no tools/tests.

## Final browser and production validation

The full Chromium suite passed on implementation commit `945a06661cd45d4de9e14b5e7db3a6e2e0f7c3d0`: 1,127 passed, five skipped, no failures, exit 0 in 19.3 minutes. The separate timing project passed at 11.2 ms per title frame against its 30 ms ceiling. All 26 production CSP cases passed. No affected-file retries or readiness-test cherry-picks were required. The supported Node 22 client production build also passed. The owned test Vite server was stopped, and the browser slot was explicitly handed to G14. This final documentation-only follow-up changes no tested product or test source.
