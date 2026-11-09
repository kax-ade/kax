# Native subscription images (G24)

This stacked change adds an explicit native Codex ChatGPT option to Asset Studio. It uses
Rust app-server transport, checks the account and image capability before submitting a turn,
asks before consuming included usage, retains a bounded Cadre result journal, and permits
explicit reference placement or asset import. It never switches to the API provider and does
not register or implement Gear Zero OAuth. G09 protected workspaces remains deferred.

## Evidence and boundaries

The protocol was checked against the installed Codex 0.163 generated app-server schemas:
`account/read`, `modelProvider/capabilities/read`, `thread/start`, `mcpServerStatus/list`,
`turn/start`, `item/completed` and `turn/completed`. The official config schema confirms the
feature names. The official [image-generation guide](https://learn.chatgpt.com/docs/image-generation)
says image generation uses included Codex limits 3–5 times faster on average. No real image
turn or paid provider call was made during implementation or verification.

The route supports macOS/Linux and one validated static PNG, at most 32 MiB, 4096 pixels per
side and 16 million pixels. It retains at most 16 Cadre requests per workspace. Its descriptor
relative files reject symlinks and traversal; outputs must belong to the returned native
thread directory. Game Assets imports additionally have the catalogue's 4 MiB limit. Native
Codex originals live outside Cadre retention and survive discard, including outputs from
cancelled or failed requests. This limitation is explicit in UI, confirmation and docs.

The thread requests read-only sandboxing, disables other tools/features and refuses an effective
MCP server inventory. These controls do not establish protected workspaces: Codex still runs
with the owner's account. Cancellation closes the native transport and requests process kill;
it cannot refund consumed usage. Restart recovers running jobs as uncertain without replay.

## Review and triage

The implementer reviewed the full core/plugin diff and actual native schemas first. A Claude
inline-artifact review timed out without findings. A fresh ephemeral Codex session reviewed
inline artifacts without filesystem access; a second fresh session reviewed the fixes. The
review is limited to the pasted source and schemas; the reviewer ran no tests.

1. **Confirmed:** readiness held the journal gate while awaiting native RPCs, blocking cancel.
   It now uses a separate probe gate so journal/cancellation calls remain available.
2. **Confirmed:** simultaneous cancellation could lose an unbiased select and submit a charged
   turn. Cancellation now has selection priority and is checked again immediately before turn
   submission, together with plugin admission.
3. **Confirmed:** JSON escaping could exceed the journal's original load cap. The cap now
   accommodates all maximum prompts, and writes reject serialized journals above that cap.
4. **Confirmed:** the 4 MiB asset import limit also blocked reference placement. Only asset
   placement now applies that catalogue restriction.
5. **Rejected as an automatic cleanup change:** native Codex keeps generated originals outside
   Cadre's retained copy. Closing transport requests child termination but does not provide
   native exit custody to the journal worker. Deleting native originals or directories during
   cancellation could race native output. This patch documents native storage management
   separately instead of claiming all generated storage is bounded or deleting owner files.
6. **Confirmed in the follow-up:** discarded jobs left native actions on downloaded candidates.
   Discard now detaches the job identity while preserving the downloaded preview. Placement
   and next-reference actions disappear; the candidate remains available to the editor.
   A final follow-up identified in-flight downloads publishing after discard; a discarded-ID
   set also detaches identity at candidate publication, covered by a delayed download regression.

Self-review also found that native image notifications include duplicate inline base64.
Ingress permits a bounded 48 MiB frame, strips that duplicate, then caps queued metadata at
1 MiB. Invalid/oversized frames close the transport. Tests cover large valid image envelopes
and oversized non-image metadata.

## Validation

- Asset Studio plugin suite: 45 passed, including result pagination, identity and final hash.
- Host bridge suite: 26 passed with real bridge authorization and fake runtime calls.
- Client typecheck, full ESLint, Go lint and repository doc-link checks passed.
- Pure browser fixture flow exercises usage confirmation/cancel, no API fallback, retained
  result reopening, reference/asset placement, and detaching actions after discard. It uses a
  temporary Playwright config with no daemon global setup; it makes no native correctness
  claim. Screenshots were inspected.
- Removing final browser-download fingerprint validation made its regression test fail;
  restoring it returned all three download tests to green.
- The discard browser regression failed against the previous built plugin, demonstrating
  the stale action defect before rebuilding the fixed implementation.

- Native Asset Studio Rust suite: 35 passed, including 13 new native job/transport regressions.
  Removing the account gate and inline image stripping caused their two regressions to fail;
  restoring both guards returned the 35-case suite to green.
- Final browser run: 11 passed (native flow and existing 2D Studio cases), including a result
  download deliberately delayed across successful discard.

- Full Rust workspace, with a Go relay built from this worktree: 5,222 passed, zero failed,
  48 ignored. After the final raw-path identity correction, all 35 affected cases passed again.
- Canonical workspace identity now hashes raw OS path bytes; Linux has an additional regression
  for distinct non-UTF8 canonical targets reached through UTF8 symlinks. APFS rejects those
  names, so that platform-specific regression is not run on this Mac. A separate fresh inline
  Codex delta review found no specific defects.
- Workspace Clippy with all targets/all features and warnings denied passed. Both Rust
  manifests' formatting checks passed.
- Fresh Go `go test -count=1 ./...` against the local Postgres fixture passed in all 26 packages
  containing tests.
- An exact CLI was built from the final worktree and copied outside the shared Cargo target;
  the source-newer-than-binary comparison was silent before running the TypeScript suites.

- All TypeScript workspace suites passed (the Go workspace was run separately as above).
  The client alone passed 565 files and 8,219 cases, with 32 explicitly skipped cases, using
  the exact final CLI and complete plugin packages built from the pinned plugin source.
