# Spot evidence design review

Design-only review of [the G19 specification](../../superpowers/specs/2026-11-06-spot-comments-evidence.md),
2026-11-06. No implementation or runtime verification is claimed here.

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

## Verification

Repository Markdown links and whitespace checks pass. The repository link
checker excludes dated design/review artifacts; their local relative links were
checked separately against the proposed files.
Native, browser and unit suites are deferred to implementation; no runtime source
has changed. G19 remains open and runtime integration waits for G17's published,
reviewed head.
