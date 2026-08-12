/**
 * What the terminal view needs a terminal to *do*, with no terminal in it.
 *
 * Split from `xtermSink.ts` for a reason that is not taste: that module imports xterm's stylesheet,
 * and this repo's Playwright specs import `scenarios/registry.tsx` **in Node** to enumerate the
 * scenario ids. A chain that reaches a `.css` import from there fails with
 * `Unknown file extension ".css"` before a single test runs. So the interface lives here, the
 * implementation is reached through a dynamic `import()`, and the only thing crossing that boundary
 * statically is types - which are erased.
 *
 * Deliberately small. `resize` stays **optional** so a test double is free not to implement one, but
 * it is no longer what separates the two kinds of terminal: an agent PTY's size used to be a
 * property of its binding (design §7.3) with every viewer letterboxing, and `pty.resize` retires
 * that. Both callers resize now; who is *allowed* to is the daemon's decision, not the sink's.
 */

export interface TerminalSink {
  /** Bytes from the daemon, straight through. */
  write(bytes: Uint8Array): void;
  /**
   * Throw the screen away before replaying a snapshot.
   *
   * A `pty.snapshot` is a byte *prefix chosen to reproduce a screen*, not a delta, so replaying it
   * over existing content would double every line the daemon's ring still holds.
   */
  reset(): void;
  /** Keystrokes the user typed, as the terminal reports them (already escape-encoded). */
  onData(handler: (data: string) => void): () => void;
  /** Take keyboard focus, so the editor pane's `focus()` reaches the terminal and not nothing. */
  focus(): void;
  /** Repaint in the app's current colours. Called when the theme changes under a live terminal. */
  applyTheme(): void;
  /**
   * The terminal's own pixel size, which is what a letterbox is computed against.
   *
   * Zero for a terminal that has not been laid out (a hidden tab); `letterboxScale` reads that as
   * "do not scale" rather than as "scale to nothing".
   */
  naturalSize(): { width: number; height: number };
  /**
   * Change the rendered grid.
   *
   * This resizes the *renderer*; telling the daemon is the caller's separate job, and the order
   * matters: the daemon's `shell.resize` / `pty.resize` is what makes the child redraw at the new
   * width, so a renderer resized without it shows a screen the program does not know it has.
   */
  resize?(cols: number, rows: number): void;
  dispose(): void;
}

export interface TerminalSinkOptions {
  cols: number;
  rows: number;
  /**
   * The id of the element that says how to get the keyboard back out of the terminal.
   *
   * Set as `aria-describedby` on whatever element actually receives keystrokes, which for xterm is a
   * hidden textarea the view never sees. That is the only element a screen reader will describe when
   * focus lands here, so an escape documented anywhere else is documented nowhere: see
   * {@link file://./focusEscape.tsx}.
   */
  describedBy?: string;
  /**
   * The user toggled whether Tab types or moves focus.
   *
   * The mode lives in the sink because the sink is the only thing that sees the keystroke, and it is
   * reported out so the view can say which way round it currently is. A view that never passes this
   * still gets the escape - it just cannot describe it.
   */
  onTabMovesFocusChange?: (tabMovesFocus: boolean) => void;
}

export type TerminalSinkFactory = (host: HTMLElement, options: TerminalSinkOptions) => Promise<TerminalSink>;
