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
an in-flight opening; parent execution and final integration remain pending.

Portable Node path check/use races and filesystem-specific crash durability
remain explicit limits. No paid chats, publication, credentials or gameplay
were used. Final parent verification is recorded below when complete.
