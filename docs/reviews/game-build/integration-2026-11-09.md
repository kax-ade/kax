# Game Build integration, November 9, 2026

Author d553e280 integrated in an isolated worktree based on main97b36fde. Text
conflicts preserve current Library/Ideas registrations, dependencies, roster,
documentation, and independent scenario maps. The plugin submodule now pins
reviewed signed/pushed2c629cc9 from plugin38, reachable on feat/zero-build-flows.
Plugin merge and current parent-main integration remain pending.

Self-review preceded fresh inline Codex CLI native/client reviews because Claude
was unavailable. Reviewers ran no tools/tests and were limited to supplied text.
Two host findings were confirmed: queued mutations ignored bridge cancellation,
and pending IndexedDB transactions did not abort after authority changed. Cleanup
and scope watchers now cover the entire operation, signals reach the repository,
and awaited mutation promises keep watchers alive through settlement. Abort only
rolls back a transaction still pending; already committed data cannot be undone.

The queued-preparation regression failed1 case with10 passing. An actual
Chromium IndexedDB regression cancelled immediately after put and demonstrated
that the original code committed anyway. Corrected combined host/controller
tests passed168; the two actual browser cases passed for both direct signal and
authority-watcher cancellation, verifying no record/revision was committed.
The independent correction review found no concrete remaining defect.

The native asset-prefix finding was rejected after checking the actual grammar.
Manifest icon metadata contains glyph/tone, not arbitrary file paths; discovered
icons are only root icon.png/icon.svg, and schema-valid contribution frames use
frame/. The attempted skills/art/icon.png fixture changed icon to an invalid
string and was refused before testing the claimed regression; its red result
was invalid evidence. The fixture and tentative routing change were removed.
The imported-snapshot-ID finding was rejected against the intentional contract:
new local IDs on append/import preserve original frozen prompt bytes and source
identity. No prompt rewrite was applied. These were not silently dropped.

Supplementary reviewer uncertainties were resolved by source: the controller
requires advertised agentSkills before sending an individual toggle, preventing
old daemons from treating an ignored skill field as whole-package enablement;
the typed preference parser rejects malformed JSON/shapes and fail-closes skill
offers. The real native skill-loader tests passed29 and owner-only toggle passed1.
Those tests exercise native materialization/routing, not paid provider launches.
Parent client typechecking passed after these corrections.

Plugin38's separate report records9 confirmed fixes,2 rejected findings,18
passing plugin tests, strict source typechecking and five-file ESLint. Its
report review's native-loader wording concern was rejected using the actual
host/controller/AgentTools preference path: README describes implemented product
behavior; the report separately marks integration coverage still pending.

The first frozen install refused the newly pinned Game Design dependencies.
Updating the workspace lock and prerequisites succeeded. Package build then
refused the Game Design frame absent from this older parent base; that is not a
successful build. Current main contains that integration and must be merged
before the fresh package build and full host/frame rendering. The feature's
browser focus editor selectors now match the reviewed separate fields.
Full suites, rendered captures, production build, lint floors and safe dev-pair
restart are pending. No registry publication, credentials, paid inference,
actual provider chat, or gameplay were used.

Current main db40b9eb has now been integrated. Eleven conflicts were resolved by
retaining both Game Build and Game Design registrations, frames, scenario maps,
documentation and dependency entries. The native bundled roster is28, including
both packages. The independent inline integration pass found no concrete defect;
it reviewed the merge diff, while the earlier pass reviewed Build cancellation.
Frozen install and a fresh plugin package build passed. Regeneration measured
658 definitions and715 Rust types, with no generated-source drift. Workspace
typecheck, ESLint, Go lint and production build passed. Full suites and actual
frame validation are still running; none is claimed complete here.

The pre-rewind broad native run passed5255 cases with1 stale roster assertion
failure and59 ignored. That assertion expected27 while the observed roster was28;
it is corrected to28. The broad package run had24 passing commands and6 failing,
including the protocol's stale657 census assertions (generation measured658),
plus UI Studio, Asset Studio, Gear Zero Sync, Godot Play and Perforce. Go/Postgres
passed in that run, including loadgen. Documentation reported152 anchor failures.
All3 lint commands, typecheck, production build, CLI build and notices passed.
These original red aggregates remain recorded rather than replaced by reruns.

Actual product frames passed8 browser cases using the fresh own CLI/packages:
the authored lesson/skill/focus snapshot and explicit unsent draft, serialized
IndexedDB scopes, failure recipes,2 pending-transaction cancellation cases,
2 phone-width editor cases, and real sandboxed backup download/content plus
Keep/confirmed deletion. Both desktop and both390px phone captures were inspected.
The independent browser-test followup found no concrete defect. Plugin38 merged
first as a67919b8 with a verified GitHub signature and is now the parent pin.

Current rewind main798da24f integrated without text conflicts. Fresh regeneration
measured659 definitions and719 Rust types; the Go embedded copy and census
tests/README were updated to those measured artifacts. The corrected protocol
suite passed600 cases and Go conformance. The final independent integration pass
found no concrete defect in the supplied production diff; generated artifacts
and the separately reviewed plugin were outside that pass. Current combined
native/package/client/browser checks and dev-pair restart remain pending.

Final combined native suite passed5267 cases with0 failures and59 ignored.
The client run passed8396 cases with31 skipped, a Windows macOS-helper parser
suite failure and1 React/jsdom teardown error. Other workspace commands reported
24 passes and6 failures: UI Studio, Asset Studio, Gear Zero Sync, Godot Play,
Perforce and Go. Go/Postgres failed the loadgen zero-median assertion and a
reclaim-mail-count assertion; the latter passed its isolated rerun. Docs reported
152 unresolved anchors. Original red aggregates remain red. Typecheck, all3
lint commands including Tauri, production build and notices passed.

The complete browser run passed1210 cases, failed3, skipped1 intentional CSP
negative control and left2 unrun. The failed cases were renderer crash reporting,
ended-chat plugin restore and scene-model error recovery. All8 Game Build cases
passed in that run. An explicit one-worker rerun passed17 cases across all three
affected files and both Game Build files, covering every failure and unrun case.
All four fresh desktop/390px phone captures were inspected; labels, text areas
and controls fit without horizontal overflow. The aggregate was not relabelled
green after rerunning.

Main roster-repairef0f1ac9 integrated without conflicts as302c78f9 after the
full browser run. Its diff changes only decoder/tests/limitations/review text;
Rust, generated schemas and GUI code are identical to the full-run tree.
The combined protocol passed605 cases plus Go conformance, client typecheck
passed, and the17-case browser rerun above used this final integrated tree.
The first CLI rebuild failed because a browser test daemon held the executable;
no live daemon was killed. After tests released it, this checkout's own CLI
rebuilt successfully. The pretest binary had passed a mechanical source recency
comparison. The desktop development build passed too. The final independent
integration/report pass found no concrete defect in the supplied artifacts.
The dev pair now runs review/game-build-library: daemon47396 on7878,
Vite86036 on3000 and desktop108868. Both old and new daemons reported0 active
sessions before/after restart. Local APIs8788/8790 still refuse connections;
that separate limitation does not establish a working relay/account backend.
