# GitHub Projects team setup — design

**Date:** 2026-08-13
**Status:** approved, implementing
**Scope:** collaboration infrastructure (GitHub side), not application code

## 1. Why

CADRE moved from a single-author repo (`<owner>/cadre`) to an org repo
(`AlayaCapybara/gear-cadre` — the org's name on this date, since renamed
`AlayaGear`) so a team can work on it. Development has been
tracked in `DESIGN.md` §11 and the `docs/superpowers/specs/` tree — excellent
for *what was decided*, useless for *who is doing what right now*. This design
adds the missing layer: a shared board that says what is in flight, in which
component, and by whom.

The constraint that shapes everything below: the board must not invent a second
vocabulary. CADRE already names its parts in CLAUDE.md's commit scopes and
`DESIGN.md` §4. A board that says "Networking" where commits say `relay` would
force every contributor to translate.

## 2. Decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Board location | Org-level project under `AlayaCapybara` (the org's name on this date, since renamed `AlayaGear`), linked to `gear-cadre` | Can absorb sibling `gear-*` repos later without rebuilding |
| Ownership model | Soft — `Component` filters and routes, anyone may pick up anything | Team is small; hard ownership is a later field-default change, not a rebuild |
| Phase tracking | Native GitHub Milestones | Free progress bars, no duplicate state to sync |
| Seeding | Structure only, no issues | Team fills its own backlog |
| Repo visibility | Unchanged (left public) | Deliberately deferred by the owner — see §8 |

### Rejected: a custom `Phase` field

Phases 0–5 are complete, so a `Phase` field would read `6` on nearly every
item. A field whose value is constant is a box everyone must fill for no
information gain. Milestones carry the same signal with progress tracking
attached.

### Rejected: a "Tracked follow-ups" milestone

Milestones should be shippable increments; a grab-bag bucket with no end date
makes its own progress bar meaningless. The six known gaps in `DESIGN.md` §11
get a `tracked-gap` label and no milestone.

## 3. Fields

**`Status`** (board columns): `Backlog` → `Ready` → `In progress` → `In review`
→ `Blocked` → `Done`.

`In review` matches the repo's mandated Claude-then-Codex review loop.
`Blocked` is justified by real environment-blocked work — IPv6 opportunistic
validation needs a two-network setup, TURN-over-TLS:443 needs real certs.

**`Component`** — identical to the commit scopes in CLAUDE.md:

`protocol` · `cadred` · `adapter` · `transport` · `crypto` · `relay` · `cli` ·
`desktop` · `security` · `docs` · `infra`

Two entries do not match their directory names and must be documented, or new
contributors will guess wrong:

| Directory | Component / commit scope |
| --- | --- |
| `packages/daemon/` | `cadred` |
| `packages/client/` | `desktop` |

All others match their `packages/` directory. `security`, `docs`, and `infra`
have no package and follow `DESIGN.md` section names.

**`Priority`**: `P0` critical · `P1` high · `P2` normal · `P3` low.

**`Size`**: `XS` (<½ day) · `S` (~1 day) · `M` (2–3 days) · `L` (~1 week) ·
`XL` (too large — decompose before starting).

Built-in fields used unchanged: Assignees, Labels, Milestone, Repository,
Linked pull requests.

## 4. Views

| View | Layout | Purpose |
| --- | --- | --- |
| Board | Board grouped by `Status` | Daily driver |
| My work | Table, `assignee:@me`, Done excluded | Personal queue |
| By component | Board grouped by `Component` | Focus lens (not assignment) |
| All work | Table sorted `Priority`, then `Component` | Triage and planning |
| Current phase | Table filtered to active milestone, grouped by `Component` | "What is left in Phase 6" |

## 5. Labels

Add 14: `comp:*` for each of the 11 components, plus `tracked-gap`, `blocked`,
`needs-design`.

The nine GitHub default labels stay. `good first issue` and `help wanted` aid
onboarding; deleting labels is destructive with no upside.

### Accepted duplication: labels vs. the `Component` field

The `Component` field is what the project board groups by. Labels are what work
in the Issues tab and on pull requests, which a project field cannot reach.
Both surfaces need the information, so both exist, and triage sets both.

A GitHub Action mirroring label → field would remove the double entry. It is
deliberately not built now: it is code to own, and the friction is currently
one dropdown per issue. Revisit if intake volume makes it hurt.

## 6. Templates

New `.github/` tree (the directory does not exist today):

- `ISSUE_TEMPLATE/feature.yml` — component dropdown, description, acceptance
  criteria, `DESIGN.md` section reference
- `ISSUE_TEMPLATE/bug.yml` — component dropdown, repro, expected vs. actual,
  platform
- `ISSUE_TEMPLATE/config.yml` — blank issues stay **enabled** as an escape hatch
- `PULL_REQUEST_TEMPLATE.md` — conventional-commit title, `Closes #`, test
  evidence, Codex-review checkbox
- `CONTRIBUTING.md` — points at CLAUDE.md, documents board conventions and the
  directory→scope mapping from §3

A form dropdown cannot set a label or project field without an Action, so the
dropdown answer lands in the issue body and triage applies the label and field.
This is the §5 duplication, restated at intake.

## 7. Automation

Built-in project workflows only, no custom code:

- New `gear-cadre` issues and PRs auto-add to the project
- Item added → `Status: Backlog`
- PR ready for review → `Status: In review`
- Issue/PR closed or merged → `Status: Done`

**Known tooling limit:** built-in workflow toggles have no public GraphQL
mutation, and view configuration is only partly settable via API. The project,
fields, labels, milestone, and templates are scriptable; the remainder is a
short manual click-list. Recorded here so the gap is not mistaken for an
oversight.

## 8. Out of scope / open risks

- **Repo visibility.** `gear-cadre` is **public** while every other `gear-*`
  repo in the org is private. Given the relay auth, key-grant, and TURN
  credential code, this may be unintended. Flagged; owner deferred the
  decision. If it stays public, a secret scan and `SECURITY.md` should follow.
- **Branch protection.** `main` is unprotected. Multi-human work normally wants
  a ruleset requiring a PR, passing checks, and signed commits (the repo
  already mandates signed commits). Offered and not taken this round.
- **Team access.** Requires GitHub handles; no collaborators added.
- **Seeded issues.** None, by choice. `DESIGN.md` §11's Phase 6 workstreams and
  six tracked gaps remain the seed material whenever the team wants them.
