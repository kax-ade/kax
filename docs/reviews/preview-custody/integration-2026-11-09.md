# Preview custody integration review, November 9, 2026

This integration starts at main bf87ec8f and preserves its canonical Unicode
capture names, collision rejection, observed/opened object checks and notification
badge capability. The capability now selects only the main WebView, retaining both
the IPC isolation and notification explanations. No preview surface is registered.

Self-review preceded fresh inline Codex CLI native and Tauri reviews, used as the
independent fallback because Claude was unavailable. Reviewers received pasted
source/diffs and ran no tools or tests. Two integration defects were confirmed:

- Source stamps were captured with NFC names while the source scanner used raw
  filesystem names. A decomposed filename therefore appeared changed immediately.
  The scanner now normalizes each name to NFC and rejects collisions per directory,
  matching capture. The macOS snapshot regression also checks an unchanged watch.
- Root authorization did not authorize protected visible descendants before copying
  them. Capture now requires an authorization callback and invokes it on the pinned
  workspace, every selected component, and every opened recursive object, after
  observed/opened validation and before enumeration or payload reads. The router
  uses the actual descriptor path with the existing FsAuthorizer protected-root
  policy and checks ownership before/after authorization and path stability after
  it. These checks retain the existing two-job budget, deadline and cancellation.
  A macOS router regression refuses both direct selection and recursive inclusion
  of a protected child, while an ordinary dist inspection remains allowed.

A correction review found no further concrete defect in descriptor lifetimes or
authorization/copy ordering. This remains decision-point authorization: arbitrary
same-user rename races are not made atomic with policy checks by these changes.

The first Tauri review found no concrete defect but could not establish extraction
parity without the original bridge. A follow-up received the actual original-to-
final bridge/extraction diff and found no concrete regression in token/nonce/machine
checks, service context, explicit closure, cancellation cleanup or IPC isolation.
Neither clean inline result establishes behavior outside the supplied material.

Portable evidence executes the actual extracted production source-key block:
replacing NFC normalization with raw names failed both cases; restoring it passed
both. That probe establishes key construction, not macOS filesystem behavior.
An isolated aarch64-apple-darwin test check and Clippy with warnings denied passed
using the actual production preview modules and copied production authorizer/tests;
composition-root session/service interfaces were stubbed. No macOS runtime test of
the new protected-descendant callback was executed here. The earlier author macOS
runtime evidence in README predates these integration changes and is separate.

Final Windows suites and integration results are recorded in the PR description.
No credentials, paid inference, provider chats or Godot gameplay were used.

The reviewed implementation was signed as 6b3140a8. Pre-integration Windows native
validation passed 5,203 cases with 59 ignored and the real Go relay; Tauri passed
151 application cases and seven build-helper cases. All three lint floors passed.
Packages retained 22 successful commands/five platform-plugin failures, and full
Go/Postgres retained only the known Windows loadgen zero-median assertion.

Main 8802823e (rewind recovery) then merged without conflicts or changes to the
reviewed preview/Tauri implementation. It supplies the previously missing pooled
transport reply-command refusals; full workspace typecheck now passes. Final
integrated native/build/client checks follow in the PR description. The earlier
failed typecheck and red broad aggregates remain recorded, not reclassified green.
