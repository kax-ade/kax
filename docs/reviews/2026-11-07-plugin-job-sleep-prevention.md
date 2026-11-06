# Plugin job sleep prevention review

Base: `c6fa9eca61603c821eff37a206cb3e0bafb6b477` (#1594). Plugin source and shipped UI Studio archive: `8e850c7264f92abbf6ccf4ddc3a6a183ec2c6474`, [plugin draft #56](https://github.com/DASHUIBOJI/gear-cadre-plugins/pull/56). This work extends actual managed activity into asynchronous Asset Studio/UI Studio jobs and detached Unreal runners. Preview CPU/memory protection is separate work; OAuth and protected workspaces are excluded.

## Review and triage

Self-review preceded an independent inline source review. Claude CLI was attempted first and returned503 “No available accounts”; a fresh Codex session supplied the independent fallback. It only received the supplied source/diff, ran no tests and read no other files.

1. Confirmed: a stale heartbeat could classify a still-existing paid job as idle and let the service sweeper kill it. Sleep prevention now depends on heartbeat freshness, while idle sweeping depends on explicit settlement or exact process death. The real-child regression passes; replacing the outstanding-work check with heartbeat freshness made its assertion fail.
2. Confirmed publication requirement: the exact rebuilt vendor archive and plugin commit must exist before the core gitlink is published. Plugin draft #56 contains the .10 archive verified against editor source; this core change pins its exact commit and lock integrity.
3. Rejected absent-plugin scenario-build claim: `plugin-dependent-files.mjs` computes the transitive lexical closure. Its output explicitly includes `pluginSleepPrevention.tsx`, `scenarios/registry.tsx` and `scenarios/main.tsx`; absent-plugin TypeScript excludes that closure, and Vite includes the scenarios HTML entry only in `PLUGINS_MODE === "present"` (`vite.config.ts`). The scenario follows the existing optional-plugin build contract.
4. Confirmed: clean stdout EOF could release accounting but leave its exact child running unseen. EOF now ends that owned child. A real Node fixture closes stdout descriptor1 while staying alive; the regression passes, and returning success at EOF made it fail on the surviving child.
5. Confirmed: a heartbeat warning could suppress a later six-hour warning. Separate warning flags preserve both events. Reusing the heartbeat flag made the later-ceiling assertion fail; restored code passes.

A failed first falsification attempt hit stale shared Cargo metadata and was discarded: compile failure was never accepted as regression evidence. After refreshing this worktree's own crate entrypoints, all three final mutations failed actual tests and restored focused native tests passed31/31. The EOF fixture was corrected to close the real descriptor; `stdout.end()` alone did not produce the intended OS EOF.

## Validation

- Plugin Node tests52/52, including actual fake-provider success/failure/cancel settlement, negotiated IPC and helper launch failure without replay.
- UI Studio editor137 passed/1 skipped; native activity integration was falsified in the capture cleanup test, then restored. Exact shipped vendor/source verification passes.
- Full Rust workspace5219 passed/50 ignored (172 test suites, exit0) against the real Go relay, with no relay-skip opt-out. Actual native helper integration4/4, including macOS `pmset` ownership by the exact helper and survival of its launching Node service. Disabling the inhibitor made the real OS assertion test fail, then restoration passed. The exact production CLI built for this final workspace run was copied and checked against all current Rust source timestamps before reuse.
- Client unit suite8117 passed/33 skipped; client/editor typechecks and ESLint pass. Unreal Build view6/6.
- Actual client scenario browser2/2 at390 and1280px. Screenshots were inspected: the real Unreal Build warning wraps within the viewport and cancellation clears it. Borrowed dependency paths produced Vite font/Monaco403 diagnostics, so those screenshots used font fallback; this is not production-server or paid-provider acceptance.
- Documentation links pass. Full native, Go and broad browser results are recorded in the draft description when complete; pending checks are not claimed passed.

No job is retried, adopted by guessed PID, cancelled at the hold ceiling or resumed after restart. Host OS sleep policy remains authoritative. Service heartbeats expire after15sec, continuous background activity holds for at most6h, and detached helpers release after6h while their existing runner continues. The native helper supplies bounded static status/warnings; UI text never echoes arbitrary marker contents.
