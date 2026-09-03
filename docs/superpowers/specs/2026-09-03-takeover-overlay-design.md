# Take-over as a composer overlay

**Date:** 2026-09-03
**Component:** `desktop` (`packages/client`)
**Status:** approved

## Problem

When a session is `occupied` — a process CADRE does not manage is executing the
conversation — `SessionPanel` does not render the composer at all. In its place is
a grey note block with three parts stacked vertically: the occupancy sentence
("Another program outside CADRE is running this conversation right now (process
73612, working in C:\…\cadre), so it is read-only here."), a primary button
("Take over (stops that process)"), and a caveat paragraph ("Taking over asks
process 73612 to finish what it is writing and exit, then continues this
conversation in CADRE. If it cannot be asked, or will not exit, CADRE leaves it
running and tells you.").

Two things are wrong with it:

1. The sentence and the caveat say mostly the same thing twice. The reader meets
   "process 73612" in both, "read-only" and "continues in CADRE" are the same fact
   from two ends, and the `cwd` makes the first sentence wrap to two lines.
2. The composer disappears. A reader looking for "why can I not type" finds no
   field to not type into — the pane's bottom edge is a different component.

## Design

### The composer always renders

The `occupied` arm of `SessionPanel` no longer *replaces* `TranscriptComposer`;
it renders the composer and lays an overlay over it. The field, the paperclip,
the model picker and Send are all disabled — they already follow `writable`,
which is false for an occupied session. No `reason` text is passed under the
field: the overlay is the reason.

### One clickable region, one line

A single absolutely-positioned element covers the composer card, on a dimmed,
blurred backdrop, with one centred line of text. It is a `<button>` for a
collaborator and a `role="note"` for an observer.

| case | line | clickable |
|---|---|---|
| pid known | *Another program outside CADRE is running this conversation (process {{pid}}) — click to take over.* | yes |
| pid unknown | *Another program outside CADRE appears to be running this conversation — click to take over.* | yes |
| observer (either) | the current `occupiedByPid` / `occupiedUnnamed` sentence, then the existing `observerNoTakeover` text | no |
| take-over in flight | *Stopping that process…* (pid known) / *Taking over…* (pid unknown) | no (disabled) |

The `cwd` leaves the line. It is what made the sentence wrap, and it belongs in
the dialog beside the thing it qualifies.

There is no separate "Take over" button anywhere on the pane.

### Confirmation dialog

Clicking the region opens a Radix `Dialog` (`components/ui/dialog.tsx`, the
same primitive as Settings and the spawn dialog).

- **Title:** *Take over this conversation?*
- **Body:** what will be stopped, then the caveat.
  - pid known: *Process {{pid}}, working in {{cwd}}, is running it.* (or
    *Process {{pid}} is running it.* with no cwd), then `takeOverPidCaveat`
    unchanged.
  - pid unknown: `occupiedUnnamed`'s fact, then `takeOverUnnamedCaveat`
    unchanged.
- **Buttons:** **Cancel**, then the confirm.
  - pid known: **Take over (stops process {{pid}})**
  - pid unknown: **Take over** — this path stops nothing (the daemon cannot name
    the process), so the label must not promise that it does.

Confirm closes the dialog, sets `sentCommand` to `"takeover"` and calls
`controller.takeover(sessionId)`. The existing `sentCommand` guard is what
prevents a double send; the overlay region is disabled while it is set, and the
line reads "Stopping that process…" until the daemon answers or
`COMMAND_ACK_MS` expires. Cancel and Escape send nothing.

Focus: the dialog wrapper already restores focus to the opener on close, so a
keyboard reader lands back on the overlay region after either answer.

### What does not change

- The daemon's refusals (`ops.rs`: `refuse_observer`, the `Occupied` arm of
  `input`) are the authority; this is presentation.
- The `sentCommand` state, `COMMAND_ACK_MS`, and the clearing effects.
- The keyboard-lease take-over (`turn.acquire`), which has its own confirmation
  strip and is untouched.
- The `terminalNote` / `SessionModeBadge` logic — it already says nothing about
  occupancy.

## Files

- `packages/client/src/components/SessionPanel.tsx` — the `occupied` arm, the
  `occupancy` derivation, dialog state.
- `packages/client/src/components/TakeoverDialog.tsx` — new, the confirmation
  dialog. Small and self-contained so it can be tested without the panel.
- `packages/client/src/i18n/catalogs/{en,zh-CN}/session.ts` — new keys
  `occupiedLine`, `occupiedLineUnnamed`, `takeOverDialogTitle`,
  `takeOverDialogProcess`, `takeOverDialogProcessInCwd`, `takeOverConfirmPid`,
  `takingOverAria`; `takeOverStopsProcess` and `occupiedByPidInCwd` are removed
  with their last reader.
- `packages/client/src/components/SessionPanel.test.tsx`,
  `components.test.tsx`, `e2e/scenarios.spec.ts` — the cases that find
  *Take over (stops that process)* move to the overlay + dialog.
- `packages/client/src/scenarios/registry.tsx` — `occupied-session` and
  `occupied-session-observer` keep their ids; descriptions updated.

## Testing

Unit (`SessionPanel.test.tsx`):

- an occupied session renders the composer, disabled, with the overlay line and
  **no** `Take over` button
- clicking the overlay opens the dialog; **Cancel** closes it and sends nothing
- **confirm** closes it and sends exactly one `session.takeover`, then the
  overlay is disabled and reads "Stopping that process…"
- an observer sees a non-clickable note naming the role, and no dialog
- pid-unknown wording on the line, dialog and confirm button

Each of these must fail against the current tree before the change lands.

e2e (`scenarios.spec.ts`): the `occupied-session` case becomes click → dialog →
confirm; `occupied-session-observer` asserts no button. Screenshots of both
scenarios are taken and read before the PR is opened.
