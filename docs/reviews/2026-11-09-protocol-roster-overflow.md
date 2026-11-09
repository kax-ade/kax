# Plugin roster parser overflow — 2026-11-09

This separate protocol correction starts at current main
`97b36fde100541eba6e80da37884c04b76a419bb`. Its envelope source and existing flood
regression are unchanged from the earlier Windows-reply branch base. No Windows reply
implementation, OAuth, protected workspace, schema or generated artifact changes are included.
The plugin gitlink remains `0ccea81261b4cf82e2dbec6fbb900cdc7d590c0c`.

With Node 22.23.4 and Zod 4.6.7, the existing 200,000-null-contribution regression fails:
Zod's object parser spreads nested issues into `push` and exceeds the engine's argument
limit before `safeParse` returns. The initial whole-event parse and the whole-entry parse
both encounter this before tolerant repair can preserve the usable contributions.

The tolerant decoder now treats a container parser's `RangeError` as a refused container
and continues the existing repair. The guard also covers nested contributions and manifest
classification, so a large malformed service-method list does not interrupt repair.
Readable arms and neighbouring packages survive, rejected data is named, and the repaired
event must still pass validation. Other exception types are rethrown; strict decoder APIs
and wire schemas are unchanged. This bounds the failure mode, not the cost of parsing a
large document; it adds no input-size or CPU budget.

## Validation

- Exact current-main focused reproduction on Node 22: 46 passed, one failed with the Zod
  `handlePropertyResult` RangeError. An earlier pnpm invocation refused dependency-directory
  replacement before tests; the recorded reproduction directly invokes the installed Vitest
  entry point with Node 22 and does not count that setup error as runtime evidence.
- Corrected Node 22 envelope tests: 50 passed. New cases cover an entirely rejected flooded
  manifest, a malformed envelope after contribution repair, and a flooded nested methods list.
  The first malformed-envelope test fixture mistakenly omitted an optional field; it was
  corrected to supply an invalid field type before the green run.
- Restoring the unsafe per-contribution parse makes the nested-methods regression fail with
  RangeError; restoring the guard passes. The subsequent Node 26 envelope run passed all 50.
- Full Node 22 protocol suite: 602 passed across 51 files. Protocol Go conformance passed.
  Both protocol TypeScript checks and ESLint for the two changed TypeScript files passed.
- Full repository/native/client/browser suites have not been rerun for this separate draft.

After self-review, a fresh inline Codex session reviewed the diff and complete envelope
implementation and reported no concrete defects. Claude's bounded inline review had timed
out earlier in this session, so the independent pass used the fresh-session fallback.
The reviewer inspected supplied text only and ran no commands or tests. No findings were
rejected or left untriaged.

## Windows Integration Review

Integrated onto main db40b9eb in an isolated worktree. A fresh inline Codex pass
reviewed the full implementation and diff and found no concrete defect.
Removing the RangeError guard on this Windows machine still passed all50
original envelope cases under both Node26.2 and isolated Node22.23.4 with
Zod4.6.7. These are not successful local overflow reproductions, and do not
invalidate the earlier platform report.

Two deterministic tests now exercise a one-shot RangeError from the actual
container parser followed by real entry repair/final validation, and verify
that a TypeError still propagates. Removing the guard failed1 case with51
passing; restoring it passed604 protocol cases across51 files plus Go
conformance. The full604 also passed on Node22.23.4. Protocol typechecks and
changed-file ESLint passed. A fresh independent followup found no concrete
defect in these tests; it specifically checked mock restoration and the boundary
between injected guard coverage and a real engine overflow reproduction.
Current-main integration and broader verification remain pending.

## Final Integrated Validation

Main798da24f is integrated as dd8be9da without conflicts. The separate draft
still changes only the decoder, its tests, limitations and this report; no
generated schema or plugin changes are included. Typecheck, TypeScript lint,
Go lint, Rust workspace/Tauri formatting and Clippy, production build, CLI
build and third-party notices passed.

The full native suite passed5261 cases, failed1 uninstall-purge case and
ignored59. The failed command reported a stopped daemon, then refused to
delete state because that PID was still running. All9 uninstall cases passed
when the same test executable was rerun directly. The aggregate remains red.
The full client run passed8379 cases with32 skipped, one Windows macOS-helper
parser suite failure and4 main-test teardown errors. Other workspace commands
reported23 passes and6 failures: UI Studio, Asset Studio, Gear Zero Sync,
Godot Play, Perforce, and Go's loadgen zero-median assertion. Postgres was
configured for the Go run; this was not a database-free skip run. Documentation
reported149 unresolved anchors; the check remains red.

The complete Playwright run passed1207 cases with0 failures and1 intentional
CSP negative-control skip in20.6 minutes. The timing project ran separately
with one worker and measured21.3ms per title frame against its30ms ceiling.
The Store captures at390px and1280px were inspected and have readable controls
without overlapping cards. The browser run has no failed or unrun cases;
the native/client/package/documentation aggregates above remain red.
The CLI reused for the client/browser checks was mechanically checked fresh
in its producer checkout and had identical Rust source to this checkout;
this checkout's own CLI was subsequently rebuilt successfully.

Independent review used fresh inline Codex sessions because Claude was
unavailable. Implementation, deterministic tests and integration were reviewed
in separate passes; no concrete remaining defect was reported. These reviews
inspected supplied artifacts, not the whole filesystem, and ran no tests.
Real Windows engine-overflow reproduction remains absent, as distinguished
from the injected-parser regression above. Final report review prompted the
explicit browser-only qualification and an exact surviving-contribution
assertion in the nested-methods case. Both changes were accepted after source
triage. The final current-main protocol suite passed605 cases plus Go
conformance, and both protocol typechecks passed. The dev pair now runs this branch, with daemon32476 on7878 and
desktop127444; the old and new daemon each reported0 active sessions.
