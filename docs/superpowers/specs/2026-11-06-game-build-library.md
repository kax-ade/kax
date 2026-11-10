# Game Build library (G15)

The optional Game Build plugin owns a user-authored library of Markdown flows, per-run skills,
craft recipes and lessons. The host holds its bounded, versioned IndexedDB document, partitioned
by authenticated connection, viewer and machine. Every edit compares a revision in one transaction;
imports append new records and never replace existing lessons. Export is explicit. No automatic
learning, outcome counters or model calls are added.

Flows have a quick/build category, enabled flag, instructions and editable genre focuses. One
original built-in flow provides a starting point and can be copied. Custom skills contain a safe
SKILL.md and Markdown references. They are applied as explicit frozen prompt content for runs
prepared here; their switches do not claim to change the vendor's global skill loader. Packaged
skills use Cadre's existing loader: a catalog/read seam exposes checked package Markdown, and an
owner-only individual toggle excludes a skill from future session materialization. Existing chats
keep their frozen copies. The plugin's enabled state and dependency gates still apply to native
materialization. Catalog inspection remains inert and can read disabled package skills before
the user enables them.

A person selects a flow, genre, task and existing project through the host picker. Preparation
stores an immutable run snapshot containing the selected flow version, genre text, enabled user
skill files, preserved user lessons and any explicitly retrieved recipes. A failed check or defect
is required to retrieve recipes; retired and unrelated project recipes are excluded. Exact check
matches or meaningful multi-word overlap select at most four recipes. Retrieval never mutates the
library. The saved snapshot's prompt can be reviewed and opened in a normal unsent chat draft;
existing drafts, account changes, disconnects and plugin disablement are refused. Sending remains
the ordinary chat action. Prepared is not an execution status and no worker/time setting is offered.
Host mutations check authority immediately before synchronous send. An already-sent skill
preference or project-registration request can finish after a scope change; it is not rolled
back. Post-await checks suppress stale draft writes and success UI.

Packaged skill support extends the existing plugin roster and asset reader. A roster entry's
optional agentSkills catalog is the support advertisement, so an older daemon must never receive
an individual toggle. An optional skill selector on the existing owner-only plugin toggle changes
only that skill's setting. Only files returned by the checked skill reader may be served, with no
symlinks or scripts. Disabled skill keys are stored atomically in a separate owner preference file
and applied before native materialization. Invalid preference state fails closed for skills and
refuses mutation rather than silently re-enabling a user's choices.

Validation covers revision conflicts, imports preserving lessons, disabled skills omitted from
the prepared prompt and native loader, immutable snapshot reopening after edits, failed-check
retrieval without writes, owner/scope revocation and refusal to replace an unsent draft. A real
plugin frame scenario exercises edit/import/prepare/reload/open-draft with screenshots. Native
tests exercise the same catalog/toggle/read path used by live clients. Outside review precedes
commits and PRs; core and plugin ship as separate reviewed PRs, unmerged.
