# G20 validation

This is a partial local desktop simulation. Reference baseline and omitted parity are in
[the design](./design.md). It is not G21 physical-phone evidence.

## Verified locally

- 18 portable plugin service/persistence, report, snapshot and DOM tests passed.
- Four real installed Google Chrome tests passed: production CDP 4× slowdown/844×390 viewport,
  actual callback/busy/heap readings, error capture and browser cleanup; static page stays
  unmeasured; cancellation closes the owned browser; controlled HTTP/WebSocket listener receives
  zero off-origin game requests. CI uses explicitly provisioned Playwright Chromium for this suite.
- Four falsification runs failed at the intended assertions: changing CDP rate4→1; inventing
  callbacks for a static game; admitting private JSON; allowing stale status to replace a newer
  start. Source was restored and all 22 plugin tests passed again.
- 29 host/roster/frame tests passed, including report-ID-only Ask, host report lookup, same-chat
  identity, permission/runtime/teardown fences and no project-scope send.
- Two single-worker Playwright scenarios passed. They use the real packaged frame and bridge;
  service measurements and send destination are explicit doubles. Ask does not run automatically,
  and Stop is exercised. [Wide](./evidence/report-wide.png) and
  [narrow](./evidence/report-narrow.png) report screenshots were inspected.
- Final package build passed, carrying its own installed `playwright-core` service dependency.
- The **packaged** `dist/service/service.mjs` was driven through binary-framed IPC in a child Node
  process: idle read, observer start denial, actual 15-second Chrome check (15 samples), exact report
  retrieval. Chrome156.0.8078.48; captured revision
  `28dab570d763a5228fb6c04278bf573197596dfba6180b95d044ca2fad3bca42`.
- Full client TypeScript check and repository ESLint passed. Doc links passed after plugin files
  were staged. No Rust/Go/native sources changed; no workspace native/DB/all-GUI suite was claimed.

Focused Vitest used a temporary local config disabling global setup: none of the three selected
files needs a daemon. Browser scenarios used a temporary Vite allowlist/config for this worktree's
shared read-only dependency paths and a dedicated port3194. These local configs are not committed.
No shared daemon or desktop process was replaced.

## Review and triage

Self-review fixed missing callback versus observed stall handling, stale status/start ordering,
bounded snapshot/report reads, linked/private exports, malformed saved reports, report provenance
and late chat-context changes. User-facing limits and per-service admission wording were checked.

Claude inline full-artifact review timed out at75seconds; smaller critical slice at90seconds.
Fresh Codex full-artifact review timed out at150seconds. A fresh Codex independent fallback with a
smaller inline slice completed, reviewing runner, handlers and host Ask routing for lifecycle,
network, permissions and identity defects: [response](./evidence/independent-review.txt).
It found none visible. This was an inline-only review; no tests or omitted callers were checked by
the reviewer. The CI-test split received a separate inline followup review. It identified the provisioning
command's wrong executable: this package supplies `playwright-core`, not `playwright`. Confirmed
against the installed package's `bin`, corrected to `playwright-core install chromium`, and reran
the four browser tests with the CI Chromium channel. No finding was discarded.

## Remaining limits

No OS sandbox against malicious owner-level filesystem mutation; G09 is deferred. Admission is one
per workspace/two per service process, with no cross-daemon lock. No physical phone/LAN/QR test,
engine-specific start/touch mapping, game-state seed, GPU presentation rate, temperature, battery,
whole-process/WASM memory, leak diagnosis or automatic post-build checks. Fixed inputs can remain
in a menu. Browser-host system libraries and a configured Node runtime are installation prerequisites.
