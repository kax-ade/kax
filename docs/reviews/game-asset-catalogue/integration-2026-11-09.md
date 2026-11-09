# Asset catalogue integration review

PR #1606 is being integrated onto main d6ff8675, preserving Game Build and
the catalogue registrations. Plugin #39's reviewed commit is 33303771;
it includes merged native-preview plugin main 6cdcb0fd. The initial parent
setup therefore cannot build until parent preview PR #1605 is integrated.
Its missing preview frame registration failure is setup evidence, not a
passing host or real-daemon test.

Self-review and fresh inline Codex storage, UI, correction and recovery
reviews were used because Claude was unavailable. The reviewer ran no tools.
All concrete findings were confirmed: interrupted discard cleanup, import
publication retry, restore retry, stale usage/baseline evidence, repeated
reference budgets, trash payload quotas, disposed async import/confirmation,
selected-game navigation and frame cancellation, pending trash recovery,
zero-byte trash, retained Finish control, source read budgets and empty
receipt-directory quota. Fixes and regression evidence are in the plugin's
`game-design/review-2026-11-09.md`.

Ten initial and five recovery regressions failed before fixes. The corrected
stale-evidence case was independently falsified against its actual guard;
the 65-empty-directory quota regression also failed before correction. The
final focused set passed 16 cases. The exact plugin source passed all 112
tests, zero failures or skips, in a Node 22 Linux container including actual
symlink/hardlink cases. Windows runs retained symlink-privilege and receipt
rename EPERM failures; the maximum-size import passed an isolated rerun.
The first container attempt omitted frame-runtime and failed module loading;
that setup error is not regression evidence. Strict browser/model/view
TypeScript and six-file ESLint passed.

The review's composer question was resolved against SessionPanel's
seedComposerIn consumer, which appends to current textarea bytes; it was a
missing-context hypothesis rather than a confirmed overwrite bug. Pending
seeds are separately appended and bounded. Host tests now cover verified
subfolder navigation without the old chat anchor and frame cleanup cancelling
an in-flight opening. At that review stage, parent execution and final
integration were pending; the completed evidence is below.

Portable Node path check/use races and filesystem-specific crash durability
remain explicit limits. No paid chats, publication, credentials or gameplay
were used.

## Parent verification

Merged preview main dc28793f, preserving both frame registrations. Fresh
frozen install, prerequisites, plugin packages, typecheck, all three lint
floors, production, own CLI and Windows desktop development build passed.
Native workspace: 5,267 passed, zero failed, 59 ignored, using the real relay.
Focused host/preview/roster/frame cases: 47 passed. Both new host regressions
failed after removing the frame-lifetime and nested-chat-anchor guards;
restoring them passed all eight catalogue host cases. The actual packaged
service passed through the worktree's real daemon, covering CAS, Final
exclusion, scoped reads, import/trash/restore and disable refusal.

All eight Assets/Design browser cases passed. Desktop dark and narrow light
captures were inspected; the conflict capture was improved to scroll the
retained description into view. The complete Chromium run reported 1,218
passed, three failed and one intentional CSP skip, no unrun cases. All three
failures were a strict locator collision: Game Design's name also labels one
of its two editor buttons. Both All and Installed assertions now scope the
name to its details button without weakening their text/paint checks. The
independent browser correction review confirmed the second Installed-loop
occurrence, which was fixed. Focused final browser/timing results follow.

Full client: 8,421 passed, one GIF failure, 32 skipped, plus the Windows
macOS-helper parser failure. The explicit GIF rerun passed all 41 cases.
Other package commands: 24 passed, seven failed (five platform plugin suites,
the catalogue's Windows symlink-privilege case, and Go). Go ran against real
isolated Postgres: loadgen zero median and server enrolment failed; the exact
enrolment case passed an isolated rerun. Docs157 unresolved anchors remain
red; notices passed. The full client/browser runs used the freshly built
readiness-worktree CLI after proving identical Rust sources and no newer
crate source/manifests/locks. The later real-daemon rerun used this worktree's
own fresh CLI. Original failed aggregates remain red.

Final Assets/Design/Store browser rerun: all 14 passed. The improved conflict
capture visibly retains the description and was inspected. The separate
one-worker roster timing case passed at 24.4 ms per title frame (30 ms
ceiling). Plugin #39 merged first as e3f25eb6 with a valid GitHub signature;
the parent pins that reachable commit. Its tree differs from tested33303771
only in the plugin review record. The shared development pair now runs
review/game-asset-catalogue; old and new daemons reported zero active sessions
at restart. API8788/8790 remain unavailable.

Readiness main bfdc7c80 merged without conflicts; it adds only the reviewed
Git summary helper use and its report. All 31 Git/Assets/Design/Store browser
cases passed on that final integration. Client typecheck and focused ESLint
were rerun. No additional complete native/client/browser invocation is
claimed for this test-only final merge. Final report review is recorded in
the PR description.
