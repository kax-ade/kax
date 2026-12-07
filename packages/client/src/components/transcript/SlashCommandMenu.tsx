/**
 * The `/` menu, driven by what is being typed in the composer.
 *
 * Shares {@link useComposerTypeahead} with the `@`-menu, so everything hard about living beside
 * assistant-ui's textarea — the capture-phase Enter, the write-back, the IME guard, the aria wiring
 * — is settled there and not restated here. What is left is which rows to draw.
 *
 * # Two kinds of row
 *
 * A **command**, on the name stage, and an **argument word**, once the name is complete — `pause`
 * after `/goal `, a model id after `/model `. Both come from one spec (`slashQuery.ts`), because the
 * hook keeps one run and the run says which stage it is; two menus would be two ideas of where the
 * caret is. The argument rows for `/model` are the machine's roster, which is why the spec closes
 * over `models` and is memoised per roster rather than being module-level as it once was.
 *
 * # Choosing a row only writes text
 *
 * It never dispatches. A reader can type `/goal ship it` and press Enter without the menu having
 * opened at all, so the *send* seam is where a command is understood (`slashCommands.ts`), and
 * making the menu a second understanding of the same string is how the two come to disagree.
 *
 * # A refused row is shown, and can still be chosen
 *
 * Showing it is the design's requirement — a capability a vendor lacks must produce "a stated
 * refusal rather than a silently missing entry", or a reader never learns the feature exists. It
 * stays *choosable* because the alternative is worse: a row the highlight can land on where Enter
 * does nothing is a keyboard dead end, and one skipped by the arrows is a row nobody can read the
 * reason on. So it completes like any other, and the send seam repeats the refusal — the reason is
 * visible before the attempt and again if the reader insists.
 */

import { useMemo } from "react";
import type { SlashCommand } from "@cadre/protocol";
import type { TFunction } from "i18next";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useComposerTypeahead, type TypeaheadSpec } from "./composerTypeahead.js";
import { TypeaheadPopover } from "./TypeaheadPopover.js";
import {
  CADRE_COMMANDS,
  COMMANDS_WITH_ARGUMENTS,
  type CadreCommand,
  type CommandWithArguments,
} from "./slashCommands.js";
import {
  findSlashQuery,
  matchSlashRows,
  replaceSlashRow,
  type ModelChoice,
  type SlashRow,
} from "./slashQuery.js";
import { EYEBROW } from "../ui/typography.js";

const NO_MODELS: readonly ModelChoice[] = [];

const isCadreCommand = (name: string): name is CadreCommand =>
  (CADRE_COMMANDS as readonly string[]).includes(name);

const takesArgument = (name: string): name is CommandWithArguments =>
  (COMMANDS_WITH_ARGUMENTS as readonly string[]).includes(name);

/**
 * What to show beside a command's name.
 *
 * CADRE's own prose comes from the catalogue and the vendor's comes off the wire — see
 * `SlashCommand` in the protocol for why the two travel differently. A `cadre` command this build
 * does not know has neither, and shows nothing rather than a key.
 */
function describe(command: SlashCommand, t: TFunction): { hint: string; description: string } {
  if (command.source === "vendor") {
    return { hint: command.argumentHint ?? "", description: command.description ?? "" };
  }
  if (!isCadreCommand(command.name)) return { hint: "", description: "" };
  return {
    // Only the three that take one have a key; see `COMMANDS_WITH_ARGUMENTS`.
    hint: takesArgument(command.name) ? t(`session.commands.hint.${command.name}`) : "",
    description: t(`session.commands.label.${command.name}`),
  };
}

/** The localised reason, or the honest fallback when the daemon named one this build cannot. */
function refusalText(command: SlashCommand, vendorName: string, t: TFunction): string | undefined {
  if (command.refusal === undefined) return undefined;
  return command.refusal === "vendorLacksCapability"
    ? t("session.commands.refusal.vendorLacksCapability", { vendor: vendorName })
    : t("session.commands.unavailable");
}

/**
 * The name, which is unique within one advertisement: the daemon merges CADRE's commands over the
 * vendor's, so a collision has already been resolved before this list arrives. An argument word is
 * unique within its grammar, a model id within its roster, and the two kinds never share a list.
 * Using the visible text keeps `aria-activedescendant` pointing at something a reader can also see.
 */
const rowKey = (row: SlashRow): string => (row.kind === "command" ? row.command.name : row.value);

export function SlashCommandMenu({
  commands,
  vendorName,
  localRefusal,
  models = NO_MODELS,
  disabled = false,
}: {
  /** This session's advertisement, CADRE's commands already ahead of the vendor's. */
  commands: readonly SlashCommand[];
  /** The vendor as a person writes it, for the refusal sentence. Owned by the caller, which has it. */
  vendorName: string;
  /**
   * Why a command cannot run **in this pane**, as opposed to on this vendor — already localised.
   *
   * The daemon's `refusal` answers the vendor question and can answer no other: it knows nothing
   * about worktrees or which pane a session is drawn in. This is the caller's half of the same
   * question, and the caller reads the identical function when it dispatches — which is what stops
   * a row being shown as available and then refused on send.
   */
  localRefusal?: (name: string) => string | undefined;
  /** What `/model ` may complete to: the machine's roster for this vendor. Empty offers nothing. */
  models?: readonly ModelChoice[];
  disabled?: boolean;
}) {
  const t = useT();
  const spec = useMemo<TypeaheadSpec<SlashCommand, SlashRow>>(
    () => ({
      find: findSlashQuery,
      match: (query, items, run) => matchSlashRows(query, items, run, models),
      replace: replaceSlashRow,
      key: rowKey,
    }),
    [models],
  );
  const menu = useComposerTypeahead<SlashCommand, SlashRow>({ spec, items: commands, disabled });

  /*
    Where each section after CADRE's own starts, and the heading drawn above it: one per plugin
    whose prompts are listed (under the plugin's name), then the vendor's.

    Computed from the *matched* rows rather than from the advertisement: filtering can leave a
    section empty, or leave it the only thing on screen, and a heading over nothing (or a missing one
    over everything) is worse than none. An argument stage has no command rows, so no headings.
  */
  const headings = useMemo(() => {
    const at = new Map<number, string>();
    let previous = "cadre";
    menu.matches.forEach((row, index) => {
      if (row.kind !== "command") return;
      const { command } = row;
      const section = command.plugin === undefined ? command.source : `plugin:${command.plugin.id}`;
      if (section !== previous && section !== "cadre") {
        at.set(
          index,
          command.plugin === undefined
            ? t("session.commands.vendorSection", { vendor: vendorName })
            : command.plugin.name,
        );
      }
      previous = section;
    });
    return at;
  }, [menu.matches, t, vendorName]);

  return (
    <div ref={menu.anchor} className="contents">
      {/* The `aria-expanded` a `textbox` may not carry, said as a status region. See the hook. */}
      <div role="status" className="sr-only">
        {menu.open ? t("session.commands.pickerAvailable", { count: menu.matches.length }) : ""}
      </div>
      <TypeaheadPopover anchor={menu.anchor} open={menu.open} widthPx={320} maxHeightPx={288}>
        {(style) => (
        <ul
          id={menu.listId}
          role="listbox"
          aria-label={t("session.commands.pickerAria")}
          style={style}
          onMouseDown={(event) => event.preventDefault()}
          className="surface-pop overflow-y-auto rounded-md bg-popover p-1 shadow-md"
        >
          {menu.matches.map((row, index) => {
            const key = rowKey(row);
            const rowClass = cn(
              "w-full min-w-0 cursor-pointer rounded-sm px-2 py-1.5 text-left text-sm",
              index === menu.selected ? "bg-accent" : "hover:bg-accent/60",
            );
            // `onMouseDown` rather than `onClick`: a click steals focus from the textarea first,
            // and the replacement has to write into a field that is still focused.
            const pick = (event: React.MouseEvent) => {
              event.preventDefault();
              menu.choose(row);
            };
            if (row.kind === "argument") {
              return (
                <li
                  key={key}
                  id={`${menu.listId}-${key}`}
                  role="option"
                  aria-selected={index === menu.selected}
                  onMouseDown={pick}
                  onMouseEnter={() => menu.highlight(index)}
                  className={rowClass}
                >
                  {/* Wraps rather than overflows: a model id can be longer than the menu is wide.
                      The id breaks inside itself at the menu's edge, and its label drops to the
                      next line instead of being squeezed to an ellipsis beside it. */}
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span className="max-w-full font-mono [overflow-wrap:anywhere]">{row.value}</span>
                    {row.label === undefined ? null : (
                      <span className="min-w-0 truncate text-xs text-muted-foreground">{row.label}</span>
                    )}
                  </span>
                </li>
              );
            }
            const { command } = row;
            const { hint, description } = describe(command, t);
            /*
              The daemon's reason wins where there is one: "this vendor cannot" is a fact about the
              agent and outranks "this pane cannot", which the reader can fix by moving.
            */
            const refused = refusalText(command, vendorName, t) ?? localRefusal?.(command.name);
            return (
              <li
                key={key}
                id={`${menu.listId}-${key}`}
                role="option"
                aria-selected={index === menu.selected}
                // Announced rather than enforced: the row still completes, and the send seam
                // repeats the refusal. See the header.
                aria-disabled={refused !== undefined}
                onMouseDown={pick}
                onMouseEnter={() => menu.highlight(index)}
                className={rowClass}
              >
                {/*
                  A heading rides *inside* the first row of its section rather than being a sibling
                  `li`. A listbox's children are its options — a bare `li` between them would be an
                  option with no name that the arrows would land on and Enter would try to run.
                  A plugin's name is the manifest's, so it is rendered as text like a description.
                */}
                {headings.has(index) ? (
                  <span
                    aria-hidden
                    className={`${EYEBROW} mb-1 mt-1 block border-t border-border pt-1`}
                  >
                    {headings.get(index)}
                  </span>
                ) : null}
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span className="max-w-full font-mono [overflow-wrap:anywhere]">/{command.name}</span>
                  {hint === "" ? null : (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">{hint}</span>
                  )}
                </span>
                {/*
                  A vendor's description is untrusted text from another program. Rendered as text
                  and clamped to one line: the recorded fixture holds paragraph-length entries, and
                  a menu row that grows to a paragraph pushes the rest of the list off screen.
                */}
                {description === "" ? null : (
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {description}
                  </span>
                )}
                {refused === undefined ? null : (
                  <span className="mt-0.5 block whitespace-normal break-words text-xs text-warn">{refused}</span>
                )}
              </li>
            );
          })}
        </ul>
        )}
      </TypeaheadPopover>
    </div>
  );
}
