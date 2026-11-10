# Integration review, November 9, 2026

The implementer reviewed the complete production code and tests, then used fresh
Codex CLI inline review sessions because the other harness was unavailable.
Reviewers had the pasted sources and could not execute or inspect other files.
The final follow-up reported no remaining concrete defects in that material.

All five findings were confirmed against source and corrected:

- Capture now compares no-follow directory-entry metadata with the opened file's
  device/inode and checks both observed link counts. Unlinking a public hard link
  after open cannot hide its original outside link count.
- Captured public names, selected entries and decoded request paths use NFC.
  Canonically colliding entries, including directories, fail the capture.
- Oversized decimal range ends and suffixes saturate and clip to the asset;
  oversized starting offsets remain unsatisfiable.
- If-Range falls back to the complete representation because no entity tag or
  Last-Modified validator is published.
- Existence preconditions precede ranges. If-Match is evaluated first;
  If-None-Match `*` produces a bodyless 304 without an incorrect zero length.

The review host was Windows. It could not execute the macOS descriptor capture
or the module's native filesystem/server tests. Earlier macOS execution claims
in the author review records were not independently repeated during integration.

An isolated harness included the exact production module and tests and passed
an `aarch64-apple-darwin` cross-target typecheck and Clippy with warnings denied.
The harness supplied the same direct dependencies and replaced only the mkfifo
test's process-command wrapper. This checks compilation, not macOS execution.

Three portable probes mechanically extracted production source without changing
its logic. The numeric range probe failed the original overflow behavior and
passed two tests after correction. The request-parser probe failed the original
If-Range behavior and passed two tests after correction. The complete HTTP
server ran against a synthetic file capture over real Windows localhost sockets:
precondition ordering failed before correction and both tests passed afterward.
Those requests exercised GET/HEAD, 304 framing, 412 precedence, successful wildcard
matching, oversized ranges and If-Range fallback. The synthetic capture does not
test macOS filesystem containment or Unicode directory behavior.

The prerequisite remains macOS-only and unregistered. It adds no callable
service, UI, automatically started listener or project execution. Windows broad
suite results are recorded separately in the PR; excluding this module from a
Windows build does not execute its macOS tests.
