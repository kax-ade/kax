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
 * Deliberately small. `resize` is **optional**, and its optionality is the design: an agent PTY's
 * size is a property of the binding (design §7.3) and viewers letterbox, so a terminal view of one
 * has no size-changing operation to offer. A **plain shell terminal** does — it has no binding — so
 * the same sink serves both and the caller asks rather than assumes.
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
   * Change the rendered grid. Present only where a size change is meaningful — see the file comment.
   *
   * This resizes the *renderer*; telling the daemon is the caller's separate job, and the order
   * matters: the daemon's `shell.resize` is what makes the child redraw at the new width, so a
   * renderer resized without it shows a screen the program does not know it has.
   */
  resize?(cols: number, rows: number): void;
  dispose(): void;
}

export interface TerminalSinkOptions {
  cols: number;
  rows: number;
}

export type TerminalSinkFactory = (host: HTMLElement, options: TerminalSinkOptions) => Promise<TerminalSink>;
