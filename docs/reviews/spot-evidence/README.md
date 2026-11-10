# Spot evidence design review

This file records historical author checks from November 6, 2026. Current
integration corrections and validation are recorded in
[the November 9 report](../spot-evidence-integration-2026-11-09.md).

Reviews of [the G19 specification](../../superpowers/specs/2026-11-06-spot-comments-evidence.md),
2026-11-06. The design reviews precede the independent core implementation.
The core remains unwired to user-visible native/plugin/composer flows.

The author reviewed the specification first. Claude was unavailable in this
session; an independent fresh Codex CLI session reviewed the complete artifact
inline with explicit instructions not to read files or run commands. The reviewer
saw the stated G17 dependency and generic send API constraints. Its findings are
preserved in [spec-review.txt](./spec-review.txt). This review establishes only
what was visible in that supplied text.

## First-pass triage

All eight findings were confirmed as design underspecification and corrected.
No finding was silently dropped or rejected.

1. **High, live-state loss before consent:** Product flow now requires host
   disclosure and confirmation before capture/stop, a cancel-alive path, and
   distinct capture-failure and uncertain-stop handling.
2. **High, image/model render custody:** Capture custody identifies the
   plugin-owned model renderer. Resource-to-pixel and camera associations remain
   explicitly viewer-supplied and unverified; host-sealed bytes do not certify
   those relationships or native-game provenance.
3. **High, identity recovery bypass:** Bounds, persistence and lifecycle requires
   the same stable machine identity pin, viewer scope and fresh authorization.
   Confirmation cannot admit changed/unprovable identities; migration is deferred.
4. **High, composer authorization/dedup boundary:** Annotation and routing boundary
   specifies one synchronous local host-store validation/mutation, durable outbox
   intent, composer operation ID, persistence-gated Send and crash reconciliation.
   It explicitly avoids claiming atomic authorization with the remote daemon.
5. **Medium, historical image representation:** Bounds, persistence and lifecycle
   retains sealed thumbnails and hashes only for history. Earlier selection uses
   actual labelled thumbnail bytes; only the separately captured current still
   can retain its full native PNG.
6. **Medium, native-call coordinator ownership:** Bounds, persistence and lifecycle
   assigns G19 a shared coordinator for capture/observe/input, a bounded explicit
   user waiter, non-queueing sampling and teardown generation invalidation. The
   existing three-second active snapshot deadline remains an honest input delay.
7. **Medium, save/reopen/delete workflow:** Product flow defines Save comment,
   Save frame, Save comparison, Saved evidence and Delete. Bounds, persistence and
   lifecycle requires atomic document/blob/reference/quota transactions and
   durable-success indication only after commit.
8. **Medium, original/derivative image limits:** Bounds, persistence and lifecycle
   separates source admission (16 MiB, 8,192-pixel axis, 16M pixels) from native/send
   limits (4 MiB, 2,048-pixel axis), retaining exact saved originals with separate
   derivative hashes/dimensions/labels. Storage failure preserves an unsaved draft.

## Second pass

After the corrections and another author review, a second fresh Codex CLI
session received the complete revised specification inline under the same
no-files/no-commands constraint. Its [response](./spec-review-second.txt) found
no concrete defects visible in that text. There were no new findings to triage.
This does not certify an implementation or behavior outside the supplied design.

## Independent core review

The independent first implementation is under `packages/client/src/evidence/`:
strict scoped receipt/document schemas, immutable image admission/sealing,
transactional IndexedDB CAS/blob references/quota, draft lifecycle, bounded
thumbnail history and native-call arbitration. After self-review and corrections,
a fresh Codex CLI fallback session received all six production modules, all tests
and the module README inline. [Its response](./core-review.txt) found no concrete
defects visible in the supplied implementation. There were no findings to triage.
The prompt explicitly described absent callers, host authority/decoder/teardown
obligations and the deferred native/plugin/unsent-composer integration.

The core passes 38 focused tests, strict isolated TypeScript and repository-wide
ESLint. Tests use `fake-indexeddb` and a controlled unit decoder; real WebKit
persistence, codecs, native pixels and GUI flows remain integration evidence.
Four deliberate mutations were each falsified by assertion, and source bytes
restored exactly: removing foreign-scope rejection; resolving saves before
transaction commit; omitting authorization recheck after recovery confirmation;
and deleting pinned history during eviction. The restored focused suite passes.
The dependency addition is test-only `fake-indexeddb`; pnpm 11.5.2 regenerated the
lockfile with only its importer, integrity and snapshot entries.

Full client typecheck reports two TS2322 errors in unchanged
`packages/assistant-ui-base/src/primitives/composer/ComposerInput.tsx`, lines 444
and 451 (`onChangeCapture` event handler incompatibility). A second full check
excluding all of `src/evidence` reproduced exactly those two errors. The strict
isolated evidence check passes; this checkpoint does not claim a green full
client typecheck or modify that unrelated composer implementation.

## Verification

Repository Markdown links and whitespace checks pass. The repository link
checker excludes dated design/review artifacts; their local relative links were
checked separately against the proposed files.
The focused core tests use an isolated Node Vitest config to avoid claiming or
starting daemon/plugin global setup while another workstream holds the native
and browser slots. Full native/browser/client integration suites remain due
after wiring. G19 remains open; runtime integration waits for G17's published,
reviewed head.

## Final integration addendum (2026-11-06)

The implementation is now wired through the host, composer, image pane, game
preview and model preview surfaces. The historical statements above describe the
pre-integration checkpoint; the current validation supersedes the earlier
"unwired" and red-typecheck status.

A fresh independent Codex fallback review (Claude was unavailable) inspected the
complete integration diff inline. It found two lifecycle defects: a surviving
split-pane composer was not restored after its duplicate disposed, and a disposed
retained draft guard could not be released after a context rebind. Both were
confirmed against the source, fixed, and covered by regressions. A later focused
review found no additional concrete defects. The ordinary-draft guard was also
corrected after the full client suite exposed that it incorrectly blocked sends
when no retained evidence operation existed and local evidence custody was
unavailable. Findings and triage are preserved in `/tmp/cadre-g19-final-independent-review.txt`
and `/tmp/cadre-g19-independent-followup.txt` for the review session.

Final evidence checks include 124 focused tests in 14 files, 14 external plugin
tests, 569 client test files (8,207 passed, 33 skipped), uncached client
TypeScript typecheck, and 11 Chromium integration cases (G19 plus existing game
and model plugin cases). The browser cases exercise real browser codecs and
IndexedDB with explicit daemon/native/staging doubles; they do not certify a
live Rust daemon, WebKit, or continuous video capture. The full non-client TS
workspace suites, PostgreSQL-backed Go suite, Go lint, repository ESLint, and
322-file Markdown link check also passed. No G19 Rust or Go source changed.

The client typecheck needed a private ignored `@types/react` symlink repair in
this worktree: the dependency fallback was React 18 while the workspace uses
React 19. Reproducing the unchanged G17 baseline in a separate worktree showed
the same two original `ComposerInput.tsx` errors before that local artifact was
repaired; no source or lockfile change was made for it.
