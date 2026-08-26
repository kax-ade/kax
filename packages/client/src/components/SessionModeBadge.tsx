import { useEffect, useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { TFunction } from "i18next";
import type { SessionSummary } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { ROW_BADGE_CLASS } from "./ThisMachineBadge.js";
import { terminalAvailability, type TerminalAvailability } from "./SpawnModeChoice.js";

/**
 * Proper nouns, and therefore **not** catalog entries: "Claude" and "Codex" are the products' names
 * in every language. (`SessionPanel` and `SpawnModeChoice` each hold an identical copy and each say
 * so; deduplicating the three is a separate change, and this one deliberately leaves them alone.)
 */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * **Why this conversation has no terminal**, in the one sentence that fits the reason it actually
 * hit - three reasons, because each sends the reader somewhere different.
 *
 * Moved here from `SessionPanel`, where it was composed inline for a standing banner; the banner is
 * gone and this is its only caller, so the derivation lives next to the surface that renders it.
 * The split itself is unchanged and is the point:
 *
 * - **`cli-missing`** needs an install, and carries the daemon's own resolution failure verbatim
 *   because that message names the executable it looked for and the two fixes. The sentence in
 *   front of it states the *consequence* rather than the cause: the resolver refuses a `.cmd` shim
 *   it cannot spawn and a path variable that is set but not absolute as well as an absence, so only
 *   the daemon knows which one this machine hit.
 * - **`no-pty-adapter`** is a native module that failed to load on a machine that can otherwise run
 *   the vendor, and another machine may well still offer a terminal.
 * - **`vendor`** is the product-wide Preview gate (D9), which no retry and no other machine
 *   changes.
 *
 * One sentence covering all three would be false to two of the readers, and the wrong one of the
 * three - `node-pty` told to somebody who never installed the CLI - is worse than saying nothing.
 */
export function terminalUnavailableSentence(
  t: TFunction,
  terminal: TerminalAvailability,
  vendorName: string,
): string {
  if (terminal.reason === "cli-missing") {
    return `${t("session.sessionPanel.cliMissing", { vendor: vendorName })} `
      + (terminal.detail ?? t("session.sessionPanel.cliMissingDetail", { vendor: vendorName }));
  }
  if (terminal.reason === "no-pty-adapter") return t("session.sessionPanel.noPtyAdapter", { vendor: vendorName });
  return t("spawn.spawnModeChoice.terminalGated");
}

/**
 * What each interface *is*, in the words the spawn dialog already uses to describe it.
 *
 * Reused rather than rewritten so a reader who chose the interface at spawn time and a reader who
 * asks about it a week later inside the conversation are told the same thing - and so there is one
 * place to edit when one of these claims stops being true. `costApprovalSettings` is deliberately
 * left out: it is a fact about where the CLI reads its own configuration, which is the answer to a
 * question nobody is asking from a badge on a title bar.
 */
const MODE_NOTES = {
  pty: [
    "spawn.spawnModeChoice.costBothViews",
    "spawn.spawnModeChoice.costChatLag",
    "spawn.spawnModeChoice.costApprovalDeadline",
  ],
  chat: ["spawn.spawnModeChoice.chatOnly"],
} as const satisfies Record<"pty" | "chat", readonly MessageKey[]>;

/**
 * **A small badge beside the session title, naming the interface this conversation runs as.**
 *
 * # What it replaced, and why it is a badge
 *
 * The Preview gate's paragraph - "Terminal (pty) bindings are gated off for the CADRE Preview…" -
 * used to be a standing banner across the top of every chat session. Every clause of it is
 * load-bearing (see `spawn.spawnModeChoice.terminalGated`), and none of it ever changes: it was
 * four lines of unchanging product policy occupying the first thing a reader sees inside a
 * conversation they opened to read a transcript. The instruction was to stop showing it there and
 * to put it behind a badge on the title instead, which is what this is.
 *
 * **Nothing was dropped in the move.** The mode's name is on the badge; the mode's description and
 * the whole gate paragraph are one click inside it. That "one interaction" bound is the constraint
 * the component is built to, and it is why the panel is a real disclosure rather than a `title`
 * attribute: a paragraph on a tooltip is reachable by a mouse and by nothing else, so a keyboard or
 * touch reader would have had the information deleted rather than tidied.
 *
 * # The gate note is not shown for a machine that is missing a terminal for another reason
 *
 * `terminalAvailability` tells three refusals apart - `cli-missing`, `no-pty-adapter` and the
 * product-wide gate - and that distinction is older than this badge and survives it: see
 * {@link terminalUnavailableSentence}. A reader whose machine has no usable CLI is told about the
 * CLI, not about a Preview decision that is not their problem.
 *
 * And **no reason at all** is given when the mode is not a refusal: a session already running in a
 * terminal is not being kept out of one, and a chat session on a machine that offers a terminal
 * chose chat. Answering "why this one" in either case would invent a constraint.
 *
 * # Size
 *
 * {@link ROW_BADGE_CLASS}, the same chrome `ThisMachineBadge` and `NoAccessBadge` wear, because the
 * instruction that badges stay small has been given repeatedly and a third badge style is how that
 * stops being true. `shrink-0` is what keeps it beside a long session title rather than under one:
 * the title input is `flex-1 min-w-0` and gives way first.
 */
export function SessionModeBadge({ session }: { session: SessionSummary }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);

  /**
   * The roster row, read whole rather than by field - "advertised no PTY adapter" and "cannot
   * launch the CLI at all" produce the same empty `adapters`, and only `capabilities`/`unavailable`
   * say which of them happened. Reading one field is how the sentence in `SessionPanel` once came to
   * name `node-pty` at people whose real problem was an uninstalled CLI.
   */
  const machine = useSessionState(useShallow((s) => s.machines.get(session.machineId)));
  const isPty = session.mode === "pty";
  const terminal = terminalAvailability(machine, session.vendor);
  const modeName = t(isPty ? "spawn.spawnModeChoice.optionTerminal" : "spawn.spawnModeChoice.optionChat");
  // `VENDOR_LABELS` stays untranslated; only the anonymous fallback, which is a description rather
  // than a name, goes through a key.
  const vendorName = VENDOR_LABELS[session.vendor] ?? session.vendor ?? t("session.sessionPanel.vendorFallback");
  const why = isPty || terminal.supported ? undefined : terminalUnavailableSentence(t, terminal, vendorName);

  /**
   * Click-away, so the panel behaves like every other transient surface in the app rather than
   * needing the badge pressed a second time. `pointerdown` and not `click`: a press that starts
   * outside and ends inside should still dismiss, and `click` fires too late to beat a control the
   * reader was actually aiming at underneath.
   */
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: PointerEvent): void => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  return (
    <span
      ref={wrapRef}
      className="relative shrink-0"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        // Stopped here rather than left to bubble: this row is portaled into the title bar in buddy
        // mode, and an Escape that carried on would close the surface the badge is sitting on.
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        /* Only while there is a panel to control. `aria-controls` pointing at an id that is not in
           the document is a dangling reference, and some assistive tech reports it as one. */
        {...(open ? { "aria-controls": panelId } : {})}
        aria-label={t("session.sessionPanel.modeBadgeAria", { mode: modeName })}
        className={cn(
          ROW_BADGE_CLASS,
          FOCUS_RING,
          "bg-accent text-muted-foreground hover:text-foreground",
          open && "text-foreground",
        )}
        onClick={() => setOpen((was) => !was)}
      >
        {modeName}
      </button>
      {open ? (
        /*
          `role="group"` with a name, not a bare `<div>`: this holds several paragraphs and a list,
          so it is a region a reader arrives *in* and has to be told the subject of. Absolutely
          positioned and right-aligned to the badge, which sits at the right-hand end of the title,
          so a 20rem panel opens back across the header rather than off the edge of the pane.
        */
        <div
          id={panelId}
          role="group"
          aria-label={t("session.sessionPanel.modeBadgePanelAria", { mode: modeName })}
          className="absolute right-0 top-full z-50 mt-1 w-80 space-y-1.5 rounded-md border border-border bg-popover p-2.5 text-left text-[11px] leading-snug text-popover-foreground shadow-md"
        >
          <p className="text-xs font-medium text-foreground">{modeName}</p>
          <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
            {MODE_NOTES[isPty ? "pty" : "chat"].map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ul>
          {why === undefined ? null : (
            <div className="space-y-0.5 border-t border-border pt-1.5">
              <p className="font-medium text-foreground">{t("session.sessionPanel.modeWhyHeading")}</p>
              <p className="text-muted-foreground">{why}</p>
            </div>
          )}
        </div>
      ) : null}
    </span>
  );
}
