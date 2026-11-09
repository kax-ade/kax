# Native input provenance foundation validation

This foundation has no installed production observer, financial controller or host spending
route. These checks establish native delivery plumbing and regressions; they do not establish
an end-to-end message allowance. No paid inference or production-account writes were used.

## Completed native checks

- Final full Rust workspace: 5,539 passed, zero failed, 53 ignored across 173 suites,
  315.23 seconds. An earlier broad run also passed in 351.92 seconds. The final run includes
  the corrected observable event barriers.
- Workspace and Tauri rustfmt plus all-target/all-feature Clippy with warnings denied passed
  in 49.86 seconds. The first lint stopped on module ordering; rustfmt corrected it before
  the final run. The pre-existing empty desktop sidecar build warning is not a packaged-app
  validation; browser tests drive the separately built real CLI.
- Thirteen focused fake-adapter provenance cases passed after restoring each guard.
  Removing exact seal text matching, treating failed adapter sends as accepted, and omitting
  the outer immutable-attempt comparison each compiled and failed the targeted assertion.
  No timeout or compiler error was counted as an observed regression.
- Both broad native runs use the real locally built Go relay via CADRE_GO_RELAY_BIN;
  CADRE_LIVE_RELAY was unset. Native commands use the shared target with two Cargo build
  jobs and incremental compilation disabled. No alternative target was created.

## Completed client and static checks

Fresh plugin build, TypeScript typecheck, client production build, ESLint, Go lint,
documentation links and whitespace checks passed. The final staged documentation check
covered all 387 tracked Markdown files, including the five new foundation documents.
A fresh worktree initially lacked built
protocol and adapter exports: the first plugin build and first typecheck failed resolving
them. Building those packages and rerunning completed both checks without source changes.

Packages, services and the plugin gitlink are byte-identical to the finite build-purse parent
at a54f1cb35adf8cbb6e6b2d13418e66bcbb57de47. The parent's real-Postgres Go and nonclient
TypeScript/plugin evidence is inherited explicitly; those unchanged suites were not rerun
for this native-only foundation. See [the parent evidence](../build-generation-purses/review.md).

The fresh current normal debug CLI was built after all native edits in 47.65 seconds and
copied to an immutable test artifact, SHA-256
`a1fba0b189c86199d9d2823ec87a53e36b58ff4413aba9c2b1a58a8a6f2a15c3`.
The native source tree digest is
`c83bf0c0d9011a60d1ff9aed8150302a538099059f3d02777189e07fb1386c90`;
no source was newer than the binary. The binary stamp names the unchanged parent commit
because these reviewed foundation edits were not yet committed when it was built. Test
identity is established by source content and the recorded binary hash.

The fresh full client suite passed all 579 files: 8,432 tests passed and 33 skipped,
370.66 seconds with two Vitest workers. The native preview Node suite passed 11/11.
These suites used the exact current binary and freshly built, complete plugin packages.
The client suite overlapped the root agent's four-worker Chromium run with explicit resource
coordination; system-wide free memory remained 61–65 percent in observed samples.

Current-native focused real-daemon browser checks passed 6/6: SDK spawn/input, terminal
entry, takeover and dead-session behavior (11.50 seconds including the wrapper). Full
Chromium passed 1,189 tests with five skipped and zero failures (710.18 seconds). Both
runs used isolated checkout-specific ports, zero retries and the audited immutable CLI.

Separate quiet timing passed 1/1 with one worker and no overlapping substantial work:
10.9ms per title frame against a 30ms ceiling, 23.41 seconds including the wrapper.
The browser lane was coordinated with the root agent and released after timing. Current
generated dark desktop and narrow light native-build renders were visually inspected.
The existing interactive daemon, Vite server and desktop client remained running unchanged.

No success is inferred from the parent's CLI or browser run. The foundation has no GUI
source changes and adds no end-to-end spending behavior.
