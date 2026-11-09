# G10 Project Coordinator review

Scope: explicit local-owner working threads, native Claude/Codex dispatch, durable project
custody, retained Git results, progress/decisions, independent repair and reviewed fast-forward
landing. Stacked on the shared build journal and native writer custody PRs. G09 is deferred;
OAuth is excluded. Nested repositories and gitlinks are refused and retained, so their adoption
and landing remain a G10 follow-up.

The implementer reviewed the engine, router, host/package registration and plugin first. Claude
CLI was attempted but returned HTTP 503/no available accounts. Independent review used fresh
Codex CLI sessions, with concrete artifacts inline and instructions to perform no filesystem
access or tests. Findings below were checked against source before changes. A final fresh review
of the Git fixes and plugin delta reported no concrete defects. This only describes the supplied
artifacts; reviewers did not run the validation.

Confirmed and fixed:

- Git engine: destination branch/ref races; repository administrative identity; repair-of-repair
  ancestry; worktree admission after a crash; durable landing uncertainty; nested repository
  rechecks; UTF-8 title truncation.
- Native/router: ordinary writer races and actual process-exit observation; missing roster fences;
  interrupted runtime reconciliation; shared journal bypass; native input acceptance proof;
  cancellation cleanup; native UUID recorded before spawning; bounded active journal archival.
- Durable journal: confirming uncertain recovery publication; archived receipt/conversation/run
  attribution against current records and other archives, including a missing active document;
  immutable exact retries and retained unfinished custody.
- Authorization: current containing grants and symlink spellings reauthorize retained worktrees
  through the original project.
- Host/plugin: production host registration and binary histories above the ordinary bridge bound;
  stable operation IDs; uncertain response fencing; retained mutation receipts after failed refresh;
  lifecycle controls; per-thread drafts; reconnect/theme updates; hidden deletion; definitive host
  confirmation refusal; UUID fallback; actual host theme token names; packaged fallback artwork
  and the explicit data-permission roster.
- Final Git pass: prepared transaction abort/reap on errors; index lock retained through staged and
  unstaged validation and ref commit; native repair admission with retained conflicts; outstanding
  Git operation metadata including bisect; bounded Git output and observed timeout exit; sanitized
  inherited Git environment and disabled external diff/textconv/fsmonitor.

Rejected with evidence:

- Missing production module/package registrations in limited review excerpts: the actual daemon
  registry, bundled host registration, plugin frame/package manifest and build outputs exist and
  were exercised by compile, host tests and packaged-frame browser scenarios.
- Assertions that supplied review text alone established behavior outside that text were not
  accepted as validation. Native writer behavior was separately reviewed and tested.

Validation evidence and exact counts are recorded in the companion PR descriptions. Both PRs
remain drafts; neither merge nor auto-merge is authorized. No protected workspace boundary is
claimed: managed writer fencing covers this daemon, while arbitrary external processes and
background descendants retain the owner's ordinary access.
