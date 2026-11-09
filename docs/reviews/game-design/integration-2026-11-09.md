# Game Design integration, November 9, 2026

Current author05ca40cc was integrated onto mainee817dd8 in a separate worktree.
README, user guide, Library bridge and scenario conflicts preserve current
account documentation, visible pin/search group reordering, developed starter
identity, long directory-name support, and the existing scenario imports.
Plugin36 was reviewed, fixed, signed, pushed and merged first as dbe264cc; this
parent pins that reachable merged commit. Children39/52 now target plugin main.

Self-review preceded fresh inline Codex CLI backend/client reviews because
Claude was unavailable. Eleven of twelve findings were confirmed against actual
sources. Plugin fixes and red/green evidence are in its
game-design/review-2026-11-09.md. The core finding was search reordering using
persisted names after presentation had replaced them with project titles. Move
membership now uses effective titles inside the existing Web Lock, then swaps
the original stored objects by ID without persisting presentation data.
The regression failed with34passing; the corrected host suite passed35 cases.
Both correction reviewers found no further concrete defect in supplied code.
Reviewers ran no tools/tests; no clean verdict is treated as whole-tree proof.

The selected-image finding was rejected: explicit Cancel/reselect is documented
conflict recovery and preserves the real image file. All other findings were
fixed; none were silently dropped. Eight plugin regressions failed before fixes,
with41passing and one file-symlink privilege skip; the Library draft case failed
with10passing. Corrected combined plugin tests passed62 cases with that same
single explicit skip. Directory-junction/hardlink checks and actual child-service
IPC execute. Windows service launch tests now use fileURLToPath.

Fresh prerequisites/plugin packages, workspace typecheck, ESLint, production
build and notices passed. Four real host/frame browser scenario workflows
passed, covering chapter conflict/refresh, metadata/names/leaderboards, values,
and explicit image upload/caption/cancellation. Dark/light, metadata, conflict,
reference-board and narrow captures were inspected. These pure scenario browser
and bridge runs omit native global setup and use documented filesystem/native
doubles; native router coverage is separate. The first custom browser config
was treated as CommonJS and failed before any test; an .mts config fixed that
harness issue, without changing product code.

No paid inference, real provider chats, credentials, registry publication or
gameplay was used. Portable Node path/final-check races and per-file snapshots
remain documented. A committed mutation whose full refresh fails explicitly
reports EDIT_SAVED_REFRESH_FAILED rather than concealing that it was saved.
The original author evidence remains distinct from this integration's results.
Final broader suites and current-main results are recorded in the PR description.

Before integrating the account-controls PR, the full native workspace passed
5,237 cases with59 ignored and no failures, using the real Go relay. The CLI
build and Rust lint, including the Tauri shell, passed. The broader package run
passed23 commands and failed5 in the existing Windows/platform/plugin fixtures;
it is retained as a red aggregate. All seven fresh captures, including dark
metadata, have been inspected. Final-main native router, full client and full
browser checks remain separate from the scenario-only evidence above.

Account-controls main97b36fde integrated without conflicts. A fresh inline
integration review confirmed one additional host defect: preparing a game chat
returned stored Library metadata directly, replacing the current displayed
project title and cover. The actual frame assigns that return value. The new
regression failed with35 passing; the correction presents the original stored
document without persisting presentation fields, then rechecks caller scope.
All36 host cases passed after correction. The independent correction pass found
no further concrete defect in the supplied production source and regression.
