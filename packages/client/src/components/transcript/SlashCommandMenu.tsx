/**
 * The `/` menu, driven by what is being typed in the composer.
 *
 * Shares {@link useComposerTypeahead} with the `@`-menu, so everything hard about living beside
 * assistant-ui's textarea — the capture-phase Enter, the write-back, the IME guard, the aria wiring
 * — is settled there and not restated here. What is left is which rows to draw.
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
import {
  CADRE_COMMANDS,
  COMMANDS_WITH_ARGUMENTS,
  type CadreCommand,
  type CommandWithArguments,
} from "./slashCommands.js";
import { findSlashQuery, matchCommands, replaceSlashQuery } from "./slashQuery.js";

/** Module-level for the reason `MENTION_SPEC` is: it closes over nothing, so it never re-memoises. */
const SLASH_SPEC: TypeaheadSpec<SlashCommand> = {
  find: findSlashQuery,
  match: matchCommands,
  replace: (text, run, caret, command) => replaceSlashQuery(text, run, caret, command.name),
  /*
    The name, which is unique within one advertisement: the daemon merges CADRE's commands over the
    vendor's, so a collision has already been resolved before this list arrives. Using the name
    keeps `aria-activedescendant` pointing at something a reader can also see.
  */
  key: (command) => command.name,
};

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

export function SlashCommandMenu({
  commands,
  vendorName,
  localRefusal,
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
  disabled?: boolean;
}) {
  const t = useT();
  const menu = useComposerTypeahead<SlashCommand>({
    spec: SLASH_SPEC,
    items: commands,
    disabled,
  });

  /*
    Where the vendor's half starts, so one heading can be drawn above it.

    Computed from the *matched* rows rather than from the advertisement: filtering can leave the
    vendor section empty, or leave it the only thing on screen, and a heading over nothing (or a
    missing one over everything) is worse than none. `-1` means "no vendor rows here".
  */
  const vendorFrom = useMemo(
    () => menu.matches.findIndex((command) => command.source === "vendor"),
    [menu.matches],
  );

  return (
    <div ref={menu.anchor} className="contents">
      {/* The `aria-expanded` a `textbox` may not carry, said as a status region. See the hook. */}
      <div role="status" className="sr-only">
        {menu.open ? t("session.commands.pickerAvailable", { count: menu.matches.length }) : ""}
      </div>
      {!menu.open ? null : (
        <ul
          id={menu.listId}
          role="listbox"
          aria-label={t("session.commands.pickerAria")}
          className="absolute bottom-full left-2 z-30 mb-1 max-h-72 w-80 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md"
        >
          {menu.matches.map((command, index) => {
            const { hint, description } = describe(command, t);
            /*
              The daemon's reason wins where there is one: "this vendor cannot" is a fact about the
              agent and outranks "this pane cannot", which the reader can fix by moving.
            */
            const refused = refusalText(command, vendorName, t) ?? localRefusal?.(command.name);
            return (
              <li
                key={command.name}
                id={`${menu.listId}-${command.name}`}
                role="option"
                aria-selected={index === menu.selected}
                // Announced rather than enforced: the row still completes, and the send seam
                // repeats the refusal. See the header.
                aria-disabled={refused !== undefined}
                // `onMouseDown` rather than `onClick`: a click steals focus from the textarea
                // first, and the replacement has to write into a field that is still focused.
                onMouseDown={(event) => {
                  event.preventDefault();
                  menu.choose(command);
                }}
                onMouseEnter={() => menu.highlight(index)}
                className={cn(
                  "w-full min-w-0 cursor-pointer rounded-sm px-2 py-1.5 text-left text-sm",
                  index === menu.selected ? "bg-accent" : "hover:bg-accent/60",
                )}
              >
                {/*
                  The heading rides *inside* the first vendor row rather than being a sibling `li`.
                  A listbox's children are its options — a bare `li` between them would be an
                  option with no name that the arrows would land on and Enter would try to run.
                */}
                {index === vendorFrom ? (
                  <span
                    aria-hidden
                    className="mb-1 mt-1 block border-t border-border pt-1 text-[10px] uppercase tracking-wide text-muted-foreground"
                  >
                    {t("session.commands.vendorSection", { vendor: vendorName })}
                  </span>
                ) : null}
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0 font-mono">/{command.name}</span>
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
                  <span className="mt-0.5 block truncate text-xs text-warn">{refused}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
