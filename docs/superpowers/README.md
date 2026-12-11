# `docs/superpowers/` — dated design history

**Everything in this directory is a record, not a description of the product today.** Each file
is named `YYYY-MM-DD-<topic>.md` and says what was known, decided or planned on that date. Kax was
formerly developed under the name **CADRE**, so historical documents in this directory preserve
that name and describe code that has since been rewritten, renamed, or deleted: the TypeScript
daemon, CLI and relay they talk about are gone, and a plan's checklist was true only on the day it
was written.

Read these to learn **why** something is the way it is. To learn **what** it is now, read:

- [README.md](../../README.md), [docs/install.md](../install.md), [docs/user-guide.md](../user-guide.md)
  and [docs/known-limitations.md](../known-limitations.md) — the product as shipped;
- [DESIGN.md](../../DESIGN.md) — the architecture of record, which is kept current;
- [CONTRIBUTING.md](../../CONTRIBUTING.md) — how to build, test and send a change.

When a document here disagrees with one of those, the one outside this directory wins.

## What is in here

| Directory | What it holds |
| --- | --- |
| `specs/` | Design documents, written before the work they describe. `*-design.md` is a design; `*-findings.md` is what a spike measured. |
| `plans/` | Implementation plans derived from a spec — the task list that was followed, not a status report. |
| `notes/` | Review notes and open-item lists from a particular piece of work. |
| `research/`, `spikes/` | One-off investigations. |
| `deferred-followups.md` | Items set aside at the time; check the issue tracker for whether they are still open. |

The name comes from the [superpowers](https://github.com/obra/superpowers) Claude Code plugin
whose brainstorm → spec → plan workflow produced most of these files. Nothing in the product
depends on the directory.

## Rules for this directory

- **Do not rewrite an old document to match today's code.** It would falsify the record. If a
  decision changed, the new decision goes in a new, newer-dated document (and in DESIGN.md if it
  is architectural), which may link back to the old one.
- **Links inside these files are not checked** by `pnpm check:doc-links`, for the same reason: a
  spec links to the tree as it stood when it was written. Links *into* this directory from current
  docs are checked.
- New non-trivial work still gets a spec here before implementation; see
  [CONTRIBUTING.md](../../CONTRIBUTING.md#specs).
