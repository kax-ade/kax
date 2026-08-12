/**
 * The half of the terminal's escape hatch that a person can find.
 *
 * `xtermSink.ts` implements the key; this says it out loud. **A trap with an undocumented exit is
 * still a trap** - WCAG 2.1.2 is satisfied by "no keyboard trap *or* the user is advised of the
 * method", and nobody guesses `Shift+F6`. So it is said twice, in the two places a person actually
 * looks:
 *
 * - **Visibly**, on the terminal's own chrome, where a sighted keyboard user who has just found
 *   themselves stuck reads it without going anywhere.
 * - **To a screen reader**, as the `aria-describedby` of the hidden textarea that really holds
 *   focus (`TerminalSinkOptions.describedBy`) - the only element that gets described when focus
 *   lands in a terminal, so a note anywhere else in the pane would never be spoken.
 *
 * It also reports **which way round the mode currently is**, which the key alone cannot: a toggle
 * whose state is invisible is a toggle you press twice and give up on. The live region is what makes
 * the flip audible.
 */
import { useId, useMemo, useState } from "react";

/** Named once so the hint, the tests and the handler cannot drift into disagreeing. */
export const TERMINAL_ESCAPE_KEY = "Shift+F6";

/**
 * What the two states of the toggle mean, in the order that matters to the reader.
 *
 * The default sentence leads with what the terminal is *taking*, because that is the surprising part
 * and the reason they are reading it at all; the escape follows as the answer to it.
 */
export function terminalEscapeHint(tabMovesFocus: boolean): string {
  return tabMovesFocus
    ? `Tab moves focus out of this terminal. Press ${TERMINAL_ESCAPE_KEY} to send Tab to the program again.`
    : `Tab, Escape and Ctrl+C go to the program running here. Press ${TERMINAL_ESCAPE_KEY} to let Tab move focus out of this terminal instead.`;
}

/**
 * The state, the id and the sink options, in one place so both terminal views wire it identically.
 *
 * There are two of those views (`TerminalView`, `ShellTerminalView`) sharing one sink, and the
 * measured trap was in both. Anything either of them had to remember to do separately is a thing one
 * of them would eventually stop doing.
 */
export function useTerminalFocusEscape(): {
  tabMovesFocus: boolean;
  hintId: string;
  /** Spread into the `TerminalSinkOptions` handed to the factory. */
  sinkOptions: { describedBy: string; onTabMovesFocusChange: (next: boolean) => void };
} {
  const [tabMovesFocus, setTabMovesFocus] = useState(false);
  const hintId = useId();
  /**
   * **Stable identity, and that is load-bearing rather than an optimisation.** These options are
   * read inside the effect that *builds* the renderer, which is deliberately keyed on as little as
   * possible - a new object here would put it in the dependency list of an effect that disposes an
   * xterm and constructs another one, so the screen and the focus of whoever was typing would be
   * thrown away on every render. `setTabMovesFocus` is stable, so nothing this depends on moves.
   */
  const sinkOptions = useMemo(
    () => ({ describedBy: hintId, onTabMovesFocusChange: (next: boolean) => setTabMovesFocus(next) }),
    [hintId],
  );
  return { tabMovesFocus, hintId, sinkOptions };
}

/**
 * The visible hint, which is also the described element and also the live region.
 *
 * One element for all three on purpose: three copies of this sentence is three chances for the key
 * named on screen to stop being the key that works. `role="status"` is polite, so the flip is
 * announced after whatever the user was hearing rather than cutting into it, and it announces
 * nothing on first render - a live region only speaks when its contents *change*.
 */
export function TerminalFocusHint({ id, tabMovesFocus }: { id: string; tabMovesFocus: boolean }) {
  return (
    <p
      id={id}
      role="status"
      aria-label="terminal keyboard"
      data-tab-moves-focus={tabMovesFocus}
      className="border-t border-border px-3 py-1 text-[10px] text-muted-foreground"
    >
      {terminalEscapeHint(tabMovesFocus)}
    </p>
  );
}
