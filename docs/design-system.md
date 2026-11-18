# Design system

The desktop client (`packages/client`) and the hosted account pages (`packages/web`) take their styling from one small set of tokens. This page describes those tokens and
the rules for using them. `packages/client/src/design-tokens.test.ts` enforces the rules that can
be checked mechanically.

## Where the tokens live

The desktop uses React 19, Tailwind CSS 4 and Base UI primitives. `components.json` selects
the REUI `base-nova` registry; the setup stepper is adapted from its Base UI implementation.
Use the shared components in `src/components/ui/` so installed components keep CADRE's existing
tokens, compact sizing and focus behaviour. Radix is no longer a desktop dependency.

Transcript primitives live in `packages/assistant-ui-base/`, a narrow integration of pinned
assistant-ui headless runtimes with Base UI rendering. Its README describes the upstream import
and update process. Update its source licence and regenerate `THIRD_PARTY_NOTICES` when updating
the imported source.

| layer | file | what it holds |
|---|---|---|
| first-paint values | `packages/client/src/styles.css` (`:root`, `.dark`) | every CSS custom property, written out for the default palette |
| runtime themes | `packages/client/src/theme/` (`resolve.ts`, `apply.ts`, `builtins/*.json`) | rewrites the same properties from the chosen theme, including plugin themes |
| Tailwind bridge | `packages/client/tailwind.config.js` | maps utilities (`bg-primary`, `text-muted-foreground`, `rounded-md`, `text-2xs`) onto the properties |
| shared recipes | `packages/client/src/components/ui/` | `button`, `input`, `select`, `dialog`, `dropdown-menu`, `popover`, `switch`, `label`, plus the class constants `FOCUS_RING*` (`focus.ts`), `HIT_TARGET_*` (`hit-target.ts`), and `EYEBROW` / `SECTION_LABEL` / `PAGE_TITLE` (`typography.ts`) |

Change a value at the token, never at the call site. A theme can only restyle what reads a token.

The default **Alaya Lab** built-in follows the
[Alaya Studio design system](https://github.com/AlayaGear/alaya-studio-design-system) (October 2026).
Dark is the shipped dark system unchanged: background `#131d20`, surface `#202e31`, foreground
`#d4e2e5`, primary `#80eaff`. Light is the console's light design: white panels on a `#f5f9fa`
chrome, `#2b3134` text, brand cyan `#4fd8f5` fills carrying ink `#06323d` labels, and a deeper
`#1a7690` for cyan that is *read* (links, labels, the focus ring), darkened from the system's
`#0895bb` to clear 4.5:1. In both modes the panels are hairline outlines (`surface.borderWidth`
with `keepShadows`), text is weight 250 and emphasis 400 (`weights`), and the hovered and current
rows of a list take a cyan tint in light (`wash`). It recommends self-hosted Geologica, bundled as
one variable face so any weight renders, retains the user's monospace choice, and uses comfortable
density (36px controls) with an 8px radius. Appearance's **Use theme fonts** action applies the
recommendation explicitly; selecting a theme does not rewrite font preferences.

Three optional palette fields let a theme split a role the base ten give to one colour, each falling
back to the field it splits from: `input` (field edges, switch tracks; then `border` may be a
hairline), `accentInk` (the accent as text; then `accent` may be a pale fill whose `accentFg` label
carries it), and `wash` (the list-row tint). `theme/contrast.ts` moves its floors onto the split
fields rather than lifting them.

## Colour

Use the semantic tokens only:

- **Surfaces:** `background` (window), `card` (sidebar, panels), `popover` / `secondary` / `muted`
  (raised: menus, chips), and `accent`, an 8% foreground wash for hovers and input fills.
- **Text:** `foreground`, `muted-foreground` for secondary text, and `*-foreground` on its paired
  fill.
- **Intent:** `primary` (brand, selection), `destructive` (errors, irreversible actions), `ok`
  (connected, running, added) and `warn` (pending, dirty, modified, degraded). `primary` is a
  *fill*; where the brand colour is text or a thin line (a link, a speaker's name, a highlighted
  label) use `primary-ink`, which is `primary` unless the theme's fill is too pale to read.
- **Rows:** `row-hover` and `row-selected` for the hovered and current item of a navigation list.
- **Lines:** `border` for the edge of a card or panel, `input` for the edge of a field and an
  unchecked switch track, and `divider` for the seam between chrome and content.

Alpha modifiers work on every token (`bg-warn/15`, `hover:bg-accent/60`): Tailwind 4 mixes the
CSS variable with transparent using `color-mix`, including plugin-provided colour values.

**Not allowed:** Tailwind's own palette (`bg-emerald-500`, `text-zinc-800`) and hex colours in a
utility (`bg-[#1769aa]`). Neither changes when the user picks a theme. The only exceptions are the
two *identity* palettes, which must look the same in every theme: `Avatar.tsx`, where each person
gets one fixed colour, and `pluginIcon.tsx`, where each plugin keeps the gradient its manifest names.

Native radios, checkboxes, range sliders and progress bars take `accent-color: var(--primary-ink)`
from `styles.css`, so they follow the theme without any per-call-site class.

## Type

Families come from three tokens, and the user can change all three in Settings → Appearance:
`font-display` (headings), `font-sans` (the body; the default) and `font-mono` (code, paths, ids,
commands). Do not name a font family anywhere else.

Sizes are Tailwind's scale plus one step below it:

| class | size / line | use |
|---|---|---|
| `text-2xs` | 11 / 16px | badges, timestamps, counts, eyebrows, row metadata. **This is the smallest size in the product**, with one exception: avatar initials scale with the avatar (`Avatar.tsx`), so a 14px presence dot carries 8px letters. |
| `text-xs` | 12 / 16px | secondary text, helper and explanatory text, error messages, paths, dense controls (`Button size="sm"`) |
| `text-sm` | 14 / 20px | body text, form controls, menu items, dialog copy |
| `text-base`, `text-lg` | 16 / 24px, 18 / 28px | dialog and page titles |

The rules:

- **Anything a user has to read to make a decision is `text-xs` or larger.** That covers errors,
  warnings, explanations of a disabled control, and the path or id that tells two items apart.
  `2xs` is for glanceable metadata only.
- **No arbitrary absolute sizes** (`text-[10px]`, `text-[0.7rem]`). Relative `em` sizes are
  allowed, because Markdown uses them to size inline code relative to the surrounding text.
- **Weights:** `font-medium` for labels, row titles and buttons, and `font-semibold` for headings
  and titles. `font-bold` appears in the chrome only through `SECTION_LABEL`. These name a *role*,
  not a number: a theme's `weights` sets what each one is (Alaya Lab draws body text at 250 and
  every emphasis at 400), so never reach for `font-[350]`.
- **Group labels** use one of two recipes from `ui/typography.ts`. Do not hand-write
  `uppercase tracking-*`:
  - `EYEBROW` (`2xs`, medium, uppercase, `tracking-wide`, muted) goes over a group of rows inside
    a menu, list or dialog.
  - `SECTION_LABEL` (`xs`, bold, uppercase, `tracking-wide`, muted) goes over a section of a
    page, such as a settings section or a project in the chat list.
- **Page titles** use `PAGE_TITLE` from the same file (`font-display text-lg font-semibold
  tracking-tight`), on every workspace page: Plugins, Archived, Members and the local home. It is
  the same step as a dialog title.

## Shape and density

- **Radii:** `rounded-md` (`--radius`) for controls, cards and menus, `rounded-lg` for dialogs,
  `rounded-sm` for small inner elements, `rounded` for tiny badges and `rounded-full` for dots,
  avatars and pills. The Zero theme changes `--radius`, so do not use arbitrary radii.
- **Control height:** `h-9` for default buttons and inputs (the primitives), `h-8` for
  `Button size="sm"`, and `h-control` where density is theme-controlled.
- **Icons:** `h-4 w-4` inside default buttons (the primitive enforces this), `h-3.5 w-3.5` in
  dense rows and menus, and `h-3 w-3` beside `2xs` text.
- **Hit targets:** an icon-only control must be at least 24px. Use `HIT_TARGET_24` when the glyph
  is smaller.
- **Chat measure:** `--chat-measure` (`50rem`) is the widest the chat's text column runs. The
  transcript's scroll box centres it - `pl-[max(1rem,calc((100% - var(--chat-measure) - var(--summary-card-reserve,0px))/2))]`
  and the mirror of it on the right - so a wide pane spends its extra pixels on margin, and no line
  runs past the measure. In rem, so it follows the type size. Same token class as `--tab-max-width`
  below. The geometry is one class, `chat-column` in `styles.css`, and the session composer's dock
  takes it too (with `chat-dock`, which leaves room for the round rail when the transcript shows
  one), so the input box has the same left and right edges as the text above it (#1085);
  `e2e/composer-column.spec.ts` measures both.
- **Summary card breakpoint:** a chat panel at least `SUMMARY_CARD_BREAKPOINT_PX` (1448px) wide,
  with no other chat panel on screen, pins the Summary card (18rem, `w-72`) in the panel's top-right
  corner, **floating over the margin beside the centred text column** (owner, 2026-10-01: "the chat
  should be in the middle and do not consider the width of the panel. the panel should be like a
  floating panel"). The text column is `--chat-measure` wide and centred on the pane; it holds no
  gutter for the card, so **nothing about the column depends on the card** — not its width, not
  whether it is open, not which mode the panel is in. Closing the card therefore cannot move a line
  of text, by construction rather than by a rule that has to keep being right.
  The breakpoint is derived from the margin that centring leaves: the column needs 800px, and each
  side needs the card (288px) plus its 12px inset and 24px of air, so the card pins from
  `800 + 2 × 324 = 1448`. Below that there is no room beside the text and the card is a popover
  instead — which is what the old 1100 broke, since the margin at 1100px is only 182px - and what 1384 would now break, at 292px.
  The width is measured on the panel with a `ResizeObserver`, never on the window. The constants are
  in `components/summary/summaryModel.ts`; `e2e/chat-measure.spec.ts` holds the column's geometry and
  `e2e/composer-column.spec.ts` that the composer's card shares its edges.
- **Tab width:** an editor tab grows to fit its label up to `--tab-max-width` (15rem, `max-w-tab`)
  and ellipsizes past it, so one long session title cannot push the other tabs out of the strip.
  The full title stays in the tab's accessible name and hover. Themes do not change it.

## Components

Use the primitive in `components/ui/` rather than rebuilding one: `Button` (variants `default`,
`secondary`, `outline`, `ghost`, `destructive`, `link`), `Input`, `Select`, `Switch`, `Dialog`,
`DropdownMenu` and `Popover`. A hand-rolled `<button>` or `<input>` misses the theme's hover
behaviour, the `surface-pop` treatment of the Zero theme, disabled styling and `FOCUS_RING`.
Every interactive element needs a visible keyboard focus state, and `FOCUS_RING` (or
`FOCUS_RING_INSET` inside a menu) is the one to use.

Form fields use `bg-background` with a thin `border-input` edge and a small radius. Single-line
inputs and default select triggers are 32px tall; embedded executable-path inputs are 28px.
Use the shared `Input`, `Textarea` and `Select` primitives to keep this treatment consistent.
Fields indicate focus on their existing border with a 1px outline, avoiding a second outer frame.
Pop-surface borders are capped at 1px. Native radio inputs use a themed CSS ring and dot that stay
consistent when the window loses focus, with native rendering restored in forced-colors mode.
Executable choices use **version · path** for both detected and editable paths. The shared
`ExecutablePathEditor` keeps the path input visible with a thin border, a background matching
other form fields, and a file-browser icon on the right. Path hints sit beside the row title.
Enter applies a typed path. Diagnostics precede choices. Choice lists use shared shadcn `Item`
and `ItemGroup` components without separators or surrounding borders. Node runtime reserves the
same space for diagnostics in all resolved states.

File and directory selection uses the shared `PathPicker` with REUI's Base UI tree and
Headless Tree navigation. Keep its rows 26px tall, with 16px indentation, small Lucide
chevrons and file/folder icons, a neutral background, and one thin keyboard focus outline.
A row click selects; the chevron expands. The path bar supports typed paths on local and
remote machines. File mode keeps directories available for navigation but only returns files.

## Tool rows

Recognized file edits render one expandable row per file. The row names only the filename,
with the complete path in a tooltip, and says Created, Edited, or Deleted. Expanding it shows
the filename and line counts above the diff, without a surrounding tool card or Output
section. Each file expands independently; failed edits retain their error text. Unsupported
edit payloads keep the generic tool card so their input remains available.

A tool call in the chat is one quiet line: an icon for the kind of tool, a past-tense verb, and the
command, path or query it acted on (`Ran cargo test`, `Read …/src/App.tsx`, `Called github.search`).
While the call is running, a spinner replaces the icon and the verb is present tense. Clicking the
line, or pressing Enter or Space on it, opens a card with the command or input, the output and the
status (the exit code, and the duration when it is known). A failure is shown in words, and its exit
code ("Exit code 1") is the only `destructive` text on the row. Consecutive calls fold under a group
line, "Ran N commands" (or "Used N tools" when they are mixed). The components are `ToolCall.tsx` and
`ToolRun.tsx` in
`packages/client/src/components/transcript/`, and the tool table is in `tool-kind.ts`.

- **Keep the collapsed header short.** Open the row to read the full command. File path tooltips
  use the available window width before wrapping. Chevrons appear while the pointer is on the row.
- **One font on the title line.** The verb and the target ("Ran", then the command) are both the
  UI's `font-sans`, for every kind and for the group line; `font-mono` is for the card's contents
  only (the `$ command`, the input, the output, a diff). `e2e/tool-row-style.spec.ts` checks the
  computed `font-family`.
- **A failure colours its exit code, not the row.** The icon, verb, target, output and card border
  of a failed call look the same as a successful call's. Only the exit code on the line and in the
  footer (and a group's "some failed") is `destructive`; these labels appear on hover.
- **Thinking goes in the group header.** Reasoning between the calls joins their group, and the
  header shows the latest thought's first line (a Codex summary's bold title), in italics, with the
  count beside it. It shows while the turn runs and after it finishes, for Claude and Codex alike.
  With no readable thought, the header falls back to "Ran N commands". Opening the group shows each
  thought among the calls, in the order they happened, as the usual three-line thinking block
  that opens to its full text.
- **Wrap everything in the card; never scroll sideways.** Blocks use `whitespace-pre-wrap` with
  `[overflow-wrap:anywhere]`. `e2e/tool-row-wrap.spec.ts` checks `scrollWidth <= clientWidth`.
- **Nothing in the card scrolls; the transcript does.** A nested scroll box catches the wheel and
  fights the transcript's scroll, so no element in a tool card may compute `overflow-y: auto` or
  `scroll`. Long output is **folded**: clipped at `max-h-64` with `overflow: hidden` and a fade,
  plus a "Show full output" control that unfolds it in place. The one sideways scroll left is an
  inline diff's (`DiffBlock`), for a code line wider than the card, and it sets `overflow-y-hidden`
  because `overflow-x: auto` on its own computes the other axis as `auto` too.
  `e2e/tool-row-scroll.spec.ts` sends wheel events over an open card and checks that the transcript
  moved and nothing inside the card did.

Other features draw on a call through two slots, declared in `toolRowSlots.tsx`, rather than by
editing the row. To add one, append a `ToolRowExtension` to `DEFAULT_TOOL_ROW_EXTENSIONS`; tests
can override the list with `ToolRowExtensionsProvider`.

| slot | where it renders | rules |
|---|---|---|
| `Body` | inside the open card, between the command/input and the output | rendered only while the row is open; set `replacesInput` to leave out the raw input it replaces (an inline diff replaces an `Edit`'s JSON) |
| `HeaderActions` | on the header line, right of the toggle and outside it | always rendered, so keep it to one or two `h-3.5` icon buttons with visually hidden text, `HIT_TARGET_24` and `FOCUS_RING`; a click there does not toggle the row |

The one registered today is chat images (`chatImages/toolRowImages.tsx`), which draws a call's own
images (an image opened by `view_image`, a `Write` of an image file, a generation's saved file, or an image block in the result) in the
`Body` of its open card.

The diff work registers two: `TOOL_ROW_DIFF` (`components/diff/toolRowDiff.tsx`) draws an edit
call's compact inline diff as its `Body` (with `replacesInput`), and its `+a −b` and an "Open diff"
button as `HeaderActions`, which opens the Review tab scoped to that call. `TOOL_ROW_WRITE_DIFF` does
the same for `Write` but keeps the raw input, because a patch shows only part of the file.

`matches(call)` picks the calls an extension applies to, from the `ToolCallView` it is given
(`kind`, `toolName`, `input`, `filePath`, `output`, `running`, `failed`, `exitCode`).

The shipped extension is `SUBAGENT_TOOL_ROW` (`SubagentOpenAction.tsx`): on an `agent` call whose
child session the roster holds, an open icon that puts the subagent's transcript in a tab.

## The Summary card

One card per chat panel, at its top right below the header (#1031, #1063). It is an `aside` pinned
beside the text column in a wide panel, a popover from the header's list icon otherwise
(`components/summary/SummaryCard.tsx`, `useSummaryCard.ts`). The width token and the gutter that
keeps the column still are in "Shape and density" above.

**It is shown whether or not it has content.** A chat where nothing has happened yet pins the card
and each core section carries one muted line saying what it is waiting for (`summary.plan.empty`,
`summary.subagents.empty`, `summary.outputs.empty`). The owner asked for this directly: an empty
card is more useful than a card that appears and disappears as the agent works, and a card that is
absent cannot be found. Background commands and Sources have no useful empty state - most chats
never start either - and keep appearing only when they have rows.

It is a list of sections rather than one component per feature. A section draws through the card's
own kit (`components/summary/SectionKit.tsx`: `Section`, `SectionGroup`, `Row`, `Overflow`) and is
added to `SummaryBody`, not to a registry: the sections are not pluggable, the **git** ones are
(below).

The whole panel uses `text-xs` (12px) for primary content and main headings, with `text-2xs`
(11px) for metadata and quiet subsection labels. The shared `Row` sets the primary size for
built-in and native plugin rows alike, including commit, file, issue, and pull-request titles.

- **Goals** - the plan (`board.ts`'s newest checklist), with the current task highlighted.
- **Subagents** - every agent the chat started, running first (`useSessionSubagents`).
- **Background commands** - shells the agent left running.
- **Outputs** - files and images the chat wrote, from the diff model.
- **Sources** - MCP servers in use.
- **Git** - not a built-in: the `cadre.git-panel` plugin's section (below). It shows the branch
  (marked when it is a worktree) with ahead/behind and clickable uncommitted files, the pull
  requests (from `gh` and from the session's own record, each row saying which), and the commits
  *this session* made with the branch's history behind a disclosure. "This session's" is read off
  its transcript by the daemon (`crates/cadred/src/session_commits.rs`), never off a time window.

### Git is a plugin section

The Summary card's Git section is the **`cadre.git-panel` plugin's** `panelSection`
(`plugins/git-panel`), drawn in the card through the plugin host like any other contributed
section. The plugin publishes a [native panel document](./plugin-panel-api.md), and CADRE draws it
with the same `SectionGroup`, `Section`, `Row`, and `Overflow` components as built-in sections.
Its sandbox is a hidden data controller; it supplies no visible HTML or CSS. Branch, commits,
and changes share one fold and flat subsection labels; rows open the existing Review
tab or a safe external link. The card has no built-in git of its own: `components/git/GitSections.tsx` was
built as a plugin boundary so the feature could move, the plugin was written, and for a while both
drew side by side (#1103) until the built-in copy and the card's `git` slot were removed.
`useGitView.ts` and `gitModel.ts` stay, because the Review tab opens git diffs through them and the
plugin bridge's `openReviewDiff` uses the same path.

Data comes from the **daemon on the session's machine**, never from the webview: the daemon
resolves the session's own directory and runs `git` there. Who may read it follows #867 - anyone
with a role on the machine may read any session on it (and so its checkout), and a relay caller
with no role is refused.
## The transcript's time line

Above a **human turn**, and never above the agent's: a centred, muted separator saying when that turn
was said (#1062). It is `Meta`, the same aside primitive the rebind row uses — `text-xs
text-muted-foreground`, centred, capped at `min(75ch, 92%)`, and marked `data-cadre-time-divider`.

The form narrows as the turn gets older, which is the same rule the round header's outcome follows:

| when | renders |
|---|---|
| today | `14:32` |
| yesterday | `Yesterday 14:32` |
| inside the past week | `Tuesday 14:32` |
| older | `Sep 27, 14:32` (`9月27日 14:32` in zh-CN) |

**A turn carries one only when the reader came back to it**: the prompt after a gap of more than an
hour, or the first prompt of a new calendar day. Nothing sits above the transcript's first turn —
a separator separates, and above the first one there is nothing on the other side (#447).

**The clock and the date are `Intl`'s, with the UI's locale handed to it explicitly**; only
`Yesterday` is a catalog word. A clock reading is not a translatable string, and `undefined` falls
back to the *host* locale, which renders a Chinese UI's times in English on an English machine and
passes every English test while doing it. See `TimeDividerPart` in
`packages/client/src/components/transcript/parts.tsx`.

## Per-turn summary

The end of an assistant turn has one area for what the turn left behind: `TurnSummary` in
`packages/client/src/components/transcript/TurnSummary.tsx`. `RoundBlock` mounts it after the reply
and outside the round's fold, so it stays on screen when a finished turn folds its work away — and
**after every part of the reply**, so a section can never stand in for content the reader has not
seen. That ordering is load-bearing: the round's own message decides what is a section's business by
classifying its parts (`rounds.ts` `planAgentRun`), and a part it mistakes for *work* is folded away
with the tool calls. A `data-*` aside arriving after the closing paragraph — Claude Code writes an
`away_summary` minutes after a turn ends — used to do exactly that (#1062). Only a **tool call**
means work, whatever follows it.

It is a list of sections, not a component each feature edits. To add one, append a
`TurnSummarySection` to `TURN_SUMMARY_SECTIONS`:

```ts
{ id: "images", order: 20, Component: TurnImagesSection }
```

- **`Component`** receives `{ round, sessionId, running }`. `round.toolCallIds` joins the turn to the
  session's events; `running` is true while the turn is still going. Return `null` for a turn the
  section has nothing to say about. A turn where every section returns `null` draws nothing, not
  even a gap (`empty:hidden`).
- **`order`** leaves gaps: `10` is the edited-files card (`components/diff/TurnEditsCard.tsx`), `20`
  is the generated images. Pick a number between two to sit between them.
- A section is a card of its own: `rounded-md border border-border bg-card`, a `font-medium` title,
  and actions as `Button size="xs"`.

The edited-files card opens the **Review** tab (`workbench/reviewPane.tsx`) through
`openReview(sessionId, scope, path?)` in `components/openReview.ts`. A session has one Review tab,
and every entry point retargets it: a turn (`{ kind: "turn", key }`), one tool call
(`{ kind: "tool", toolCallId }`), the whole session, or `{ kind: "last" }`. Diffs are drawn by
`components/diff/DiffBlock.tsx`: rows are tinted `ok/15` and `destructive/15`, the line-number
gutter is pinned, code scrolls sideways inside the block and never widens the panel, and long
unchanged runs fold behind "N unmodified lines".

## States

Every surface that loads something has three states besides success, and each one says what
happened:

- **Loading:** `text-xs text-muted-foreground` with `role="status"`.
- **Empty:** a sentence that explains what would appear there, and the action that fills it if one
  exists.
- **Error:** `text-xs text-destructive` with `role="alert"`, plus a retry when the failure is
  transient.

## The web pages

`packages/web` (sign-in, registration, device approval, account deletion, the legal documents) has
no Tailwind. `src/styles.ts` declares the same custom properties in plain CSS and draws the desktop's
shapes: a borderless raised panel, filled fields, `--radius` corners, darken-on-hover buttons and
the same focus ring. The account pages retain the **Quiet Editorial, light** palette
(`theme/builtins/quiet-editorial.json`), not from the client's first-paint literals.
`packages/web/src/tokens.test.ts` reads that theme file and fails if a value drifts. It also fails
on a hex colour written anywhere outside the `:root` token block. The pages are light-only.

## Adding a token

1. Declare it in `styles.css`: a colour in both blocks (`:root` and `.dark`), a size or any other
   value that does not change with the palette once, in `:root` (like `--control-h`).
2. Give it a value in `theme/resolve.ts` if a theme should be able to change it.
3. Map it in `tailwind.config.js`.
4. Document it on this page.

For colours, the existing `styles.test.ts` checks that the property is declared in both palettes
and wired to the utility of the same name.
