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
