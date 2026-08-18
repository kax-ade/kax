# Buddy mode: the session is the window, everything else is beside it

Status: design
Date: 2026-08-12
Scope: `packages/client`
Related: `2026-08-12-session-liveness-model-design.md` (one tab per session is assumed here)

> **Amended 2026-08-15 — the mode switch is withdrawn.** The Settings → Appearance
> section described in §1 and §4 is deleted, and a saved `"workbench"` no longer loads,
> so buddy is the only arrangement the GUI produces. Workbench mode itself is *retained,
> not removed*: the `LayoutMode` type, `setLayoutMode`, every reader of `layoutMode` and
> all of the scenarios that pin the mode are still here, so restoring the choice is a
> matter of restoring that settings section. The body below is left as it was written -
> it is the record of a design decision, and the decision it records was made.

## 1. What this is

Two layout modes, chosen in Settings → Appearance and remembered:

- **workbench** — exactly what ships today. **Not modified by this work**, and that is a
  constraint rather than an aspiration: every change below is either behind the mode check or
  is pure styling that both modes share.
- **buddy** — the new default. A session is the thing you are doing; everything else is a
  reference you opened *while* doing it, and sits beside it.

CADRE defaults to **buddy**. A user who wants an IDE can have one; a user who wants a chat with
files next to it should not have to build that arrangement by hand every time.

## 2. Buddy mode, as invariants

At most two editor groups. Which exist is derived, never manually arranged:

| | |
|---|---|
| **I1** | The **left** group exists iff a session is active, and holds **exactly one** editor: that session. |
| **I2** | The **right** group exists iff at least one non-session editor is open, and holds **all** of them. |
| **I3** | When one group does not exist, the other takes the full width. When neither does, the editor part is empty as it is today. |
| **I4** | The right group's contents are remembered **per session** and restored when that session is active again. |

I2 is deliberately "anything that is not the session" rather than "anything opened from the
chat". A file opened from the Explorer and the same file opened from a transcript link are the
same file, and a rule that sends them to different places would be a rule nobody can predict.
It also means there is never a third destination to decide.

**The left group is not a pinned tab, it is a group with one member.** Pinning would leave the
session as one tab among many and rely on the user not opening a second there; a group whose
membership is enforced cannot drift.

### 2.0 The file previewer satisfies I2 with an editor, not with an empty group

*(Added 2026-08-18, when Split Editor stopped refusing and started opening a previewer.)*

The right column can now be opened deliberately, with no file in it. That looks like a hole in I2 -
a right group with nothing to hold - and it is not one: what the previewer opens is a **placeholder
editor** (`cadre.previewPlaceholder`, `src/workbench/previewPane.tsx`), a non-session editor like any
other. I2 makes the group for it without an exception, and the empty state is real content rather
than a group VS Code would draw its own watermark in.

An empty group was considered and rejected. It is exactly what §2.2's enforcement removes as
surplus, so it would appear and vanish - the original Split Editor defect, reintroduced by the
feature meant to replace it. It is also unrenderable: the watermark in an empty group is VS Code's,
and "Choose a file..." has to be ours.

Two consequences follow, both deliberate:

- The placeholder is **transient**. `planBuddyLayout` puts it in `close` as soon as any real
  reference editor exists, so a file arriving replaces it rather than sitting beside it - decided in
  the layer that already owns closing, so nothing races the enforcement loop.
- The placeholder carries **no resource**, so I4 never remembers it (`cadre-preview:/empty` names
  no file and has no provider). An empty previewer therefore survives a session switch instead of
  being restored per session, and closes when the incoming session's own files return.

### 2.1 Enforcement, not hope

VS Code lets a user drag a tab between groups, so the invariants have to be restored rather
than assumed. A watcher on the groups service reacts to an editor arriving in the wrong group by
moving it to the right one:

- a non-session editor in the left group → move right;
- a session editor in the right group → move left (replacing what is there, per I1).

This is a feedback loop and must be written as one: the move itself fires the same events, so
the watcher needs a re-entrancy guard, and a move that fails must not be retried forever. A
mis-drag correcting itself with a visible jump is acceptable; a loop that pegs a core is not.

### 2.2 Remembering, and what is actually guaranteed

Per-session state is the **identity and order of the right group's editors, plus which was
active** — a list of resources, held in a `Map<sessionId, …>` in the client store. On switching
session: save the outgoing list, close the right group's editors, reopen the incoming list.

What is guaranteed: the same tabs, in the same order, with the same one active. What is **not**
promised and must not be implied by the copy: scroll position, cursor, selection and undo
history survive only as far as VS Code's own editor-state memory carries them across a close
and reopen. Claiming more than that is claiming something this design does not implement.

Two costs to accept openly. Reopening editors on every session switch re-reads those files
through the `cadre://` provider, so a session with many open files pays for the switch — the
list is capped (see §5) rather than allowed to grow without bound. And a remembered file that
has since been deleted must be dropped quietly on restore, not surfaced as an error the user
did not cause.

## 3. Restyling (both modes)

Moderate, and it is the one part that touches workbench mode — because it is styling only, and
because a user switching modes should not feel they changed products.

- **Tabs**: 40px tall, 8px radius on the top corners.
- **Panels**: 10px radius, 6px gaps, so panels read as cards rather than as regions divided by
  hairlines.

Tab height and radius are **not colour tokens**, so `workbench.colorCustomizations` (which
`theme.ts` already drives) cannot express them. They need CSS against VS Code's own class
names, which is undocumented surface that can move between `@codingame/monaco-vscode-*`
releases. That risk is accepted and localised: all of it lives in one stylesheet with the
version it was written against recorded, so a bump that breaks it breaks one file.

## 4. The mode switch

A persisted client preference (`layoutMode: "buddy" | "workbench"`, default `"buddy"`) in the
store's existing localStorage-backed slice, edited in Settings → Appearance.

Switching mode must not destroy work: on entering buddy the editors are redistributed into the
two groups; on leaving, groups are left as they are and simply stop being enforced.

**Amended during implementation — "neither direction closes an editor" was not compatible with
I1.** Every session activation opens an editor, so a left group that may never close one
accumulates session tabs and I1 becomes decorative. The resolution: **surplus *session* editors
are closed; a file is never closed by the planner.** That is defensible because a session tab is
a *view* onto a session and not the session — closing it leaves the agent running, the
conversation in the chat list, and its transcript untouched — whereas closing a file could
discard something a user typed. This is the one place the two rules could not both hold, and it
is recorded rather than silently resolved.

A visible consequence, which surprised the implementer and will surprise users: opening a file
and then switching session closes that file, because it belongs to the outgoing session's list.
It returns when that session is active again. That is §2.2 working as designed, not a bug — but
it is the behaviour most likely to be reported as one.

## 5. Bounds and failure

- The remembered list per session is capped (proposed: 12 editors, oldest dropped) so a
  long-lived session cannot accumulate an unbounded reopen cost. When the cap drops something,
  say so — a silent truncation reads as "we remembered everything" when it did not.
- If the groups service is unavailable or a move fails, buddy mode **degrades to a single
  group** and reports it through `reportWorkbenchProblem`, rather than leaving the user in a
  half-arranged layout with no explanation.

## 6. Non-goals

Changing workbench mode's behaviour; changing the sidebar; a third editor destination; more
than two groups; syncing the mode across machines.

## 7. Testing

- The invariants, as a unit-testable state machine over "which group should this input be in":
  session left, everything else right, and the derived existence of each group.
- Opening a non-session editor splits; closing the last one collapses to full width.
- Switching sessions restores that session's right-group list, in order, with the right active
  tab — and a remembered resource that no longer exists is dropped without an error.
- A tab dragged into the wrong group is moved back, and the correction does not re-trigger
  itself.
- **Workbench mode is unchanged**: the existing e2e tab tests must pass with the mode forced to
  `workbench`, which is what proves the constraint in §1 rather than asserting it.
- Both modes render: screenshots read, not assumed.
