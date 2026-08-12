/**
 * The renderer half of PTY mode: an `xterm.js` terminal behind a four-method interface.
 *
 * ## Why xterm.js, and what it costs
 *
 * The design (§7.4) settled the protocol as **bytes, not a screen model** precisely so that a client
 * can hand them to a terminal it already has: "`xterm.js`'s `write()`, a VS Code `Pseudoterminal`'s
 * `onDidWrite`, or a raw stdout in `cadre attach`". This client had none. Nothing in the tree is
 * equivalent - the VS Code graph it embeds ships no terminal (`monaco-vscode-terminal-service-override`
 * is not a dependency, and it would pull the same xterm underneath), and a hand-rolled VT emulator
 * would have to be right about alternate screen buffers, scroll regions, SGR and wrapping before a
 * user could read the question their agent is waiting on. So this is a new dependency, measured and
 * reported: `@xterm/xterm@6.0.0` is 0.34 MiB of `lib/xterm.mjs` plus 0.007 MiB of CSS.
 *
 * It is loaded through a **dynamic import** so it lands in its own chunk: a user who never opens a
 * terminal downloads none of it. That does not reduce the total the bundle budget guards - the file
 * still ships - which is why the budget was raised deliberately rather than quietly exceeded.
 *
 * ## Why an interface rather than xterm everywhere
 *
 * Everything above this file is arithmetic and React (see `ptyStream.ts`), and both are testable in
 * jsdom; xterm is neither - it measures glyphs against a real layout engine. Confining it here means
 * the view's tests supply their own sink and never load a canvas-measuring emulator into a fake DOM.
 * The real thing is exercised in Chromium by `e2e/scenarios.spec.ts` and, on the path that actually
 * ships, `e2e/app-boot.spec.ts`.
 *
 * **Nothing may import this module statically.** The CSS import below is the reason: the Playwright
 * specs load `scenarios/registry.tsx` in Node to enumerate scenario ids, and a static chain from
 * there to a `.css` file fails with `Unknown file extension ".css"` before any test runs. The
 * interface it satisfies lives in `sink.ts` for exactly that reason.
 */

import type { ITheme, Terminal } from "@xterm/xterm";
import { TERMINAL_FOCUS_ATTR } from "./ptyStream.js";
import type { TerminalSinkFactory } from "./sink.js";
// Static *within this module*, which is itself only ever reached dynamically: 7 KiB of stylesheet is
// not worth a second chunk boundary, and a terminal whose CSS arrives after its DOM paints as a stack
// of unpositioned spans for a frame.
import "@xterm/xterm/css/xterm.css";

/**
 * The app's palette, read off the document rather than duplicated.
 *
 * `--background` / `--foreground` are written onto `:root` by the theme system, so this follows a
 * theme switch for free and a terminal in light mode is not a black rectangle. Only the two base
 * colours are mapped: the sixteen ANSI colours belong to the *program* running in the terminal, and
 * overriding them with UI accents would misreport what the agent printed.
 *
 * **`background` is live, and here is where it lands** - measured in Chromium rather than reasoned
 * about, because this file previously carried the opposite claim. xterm 6 renders through a VS Code
 * scrollable widget and writes the theme background as an *inline* style on `.xterm-scrollable-element`
 * (`getDomNode().style.backgroundColor = colors.background.css`), which is the element the screen is
 * painted on. Measured on `session-terminal` / `session-terminal-light`:
 * `.xterm-scrollable-element` computes to `rgb(10, 12, 17)` and `rgb(255, 255, 255)` respectively -
 * exactly the two themes' `--background`.
 *
 * What confused this earlier is `.xterm-viewport`: it still exists as a vestigial element and
 * `xterm.css` hard-codes `background-color: #000` on it, so *that* element measures black in both
 * themes. It is fully covered by the scrollable element that follows it in the DOM, so nothing black
 * is ever visible - but read on its own it looks like proof that the theme was ignored. Both facts are
 * now asserted in `e2e/terminal.spec.ts`, which is what keeps this from having to be re-derived.
 */
function themeFromDocument(): ITheme {
  if (typeof getComputedStyle !== "function") return {};
  const style = getComputedStyle(document.documentElement);
  const value = (name: string): string | undefined => {
    const raw = style.getPropertyValue(name).trim();
    return raw === "" ? undefined : raw;
  };
  const foreground = value("--foreground");
  return {
    background: value("--background"),
    foreground,
    // The block cursor is drawn in the text colour; without this it inherits xterm's own white and
    // is invisible on a light theme.
    cursor: foreground,
  };
}

/**
 * RIS - "reset to initial state", the escape sequence for a full terminal reset.
 *
 * Built from a char code rather than written as a literal control byte, which would be invisible in
 * every diff and eaten by the first tool that normalises the file.
 */
const RIS = String.fromCharCode(0x1b) + "c";

/** The size the terminal renders at. A constant because the font has to be *loaded* at it too. */
const FONT_SIZE = 12;

/**
 * The weight bold text is drawn at.
 *
 * `500`, not xterm's default `bold` (700): `src/fonts.ts` imports JetBrains Mono at 400 and 500 only,
 * and asking for 700 gets a synthesized bold whose glyphs are wider than the cell the terminal
 * measured - which is the same mis-measurement the font wait below exists to prevent, applied to
 * every bold run instead of to the whole screen.
 */
const FONT_WEIGHT_BOLD = 500;

/**
 * The app's mono stack, with a fallback appended.
 *
 * `--font-mono` is a single family name (`JetBrains Mono`) because everything else in the app renders
 * it inside a stack from Tailwind. A terminal has no such wrapper, so an unavailable font would land
 * on the browser's default *serif* - a proportional face in a grid of fixed cells.
 */
function fontFromDocument(): string {
  const fallback = "ui-monospace, SFMono-Regular, Menlo, monospace";
  if (typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
  return raw === "" ? fallback : `${raw}, ${fallback}`;
}

/**
 * Get the font in memory *before* xterm measures a glyph with it.
 *
 * `document.fonts.ready` alone is not enough and the difference is the whole defect: a webfont is
 * only fetched once something on the page asks for it, so on a page whose first mono text is the
 * terminal itself, `ready` resolves with JetBrains Mono still unloaded. xterm then measures the cell
 * against the fallback (wider), the real font arrives, and every character is drawn narrow inside a
 * too-wide cell - a screen that looks letter-spaced, which is exactly what the first scenario
 * screenshot showed. `fonts.load` requests it, so `ready` then means what it says.
 *
 * Guarded rather than assumed: jsdom has no `FontFaceSet`, and a family string the parser rejects
 * must not stop a terminal from opening.
 */
async function loadFont(family: string): Promise<void> {
  try {
    await document.fonts?.load(`${FONT_WEIGHT_BOLD} ${FONT_SIZE}px ${family}`);
    await document.fonts?.load(`${FONT_SIZE}px ${family}`);
    await document.fonts?.ready;
  } catch {
    /* measure with whatever the host has, as it did before */
  }
}

/**
 * Build the real thing.
 *
 * `scrollback: 0` is deliberate and is the §7.4 contract restated on this side: the daemon retains a
 * bounded ring and replays it as the snapshot, so a *second* scrollback here would show a history
 * that no other viewer has and that a re-attach would silently discard. The screen is the screen.
 */
/**
 * The way out of the terminal, and the reason it is this key and not another.
 *
 * **A terminal is an absolute keyboard trap by construction.** xterm maps `Tab` to `\t` and
 * `preventDefault()`s it, `Escape` to `ESC`, `Ctrl+C` to `ETX` - correctly, because a TUI needs all
 * three. Measured on `session-terminal` before this existed: focus lands in the terminal on load
 * (`TerminalView` takes it deliberately, so the pane is usable at all) and **twelve** different keys -
 * `Tab`, `Shift+Tab`, `Escape`, `F6`, `Shift+F6`, `Ctrl+F6`, `Ctrl+Tab`, `Ctrl+Shift+Tab`, `Alt+Tab`,
 * `Alt+ArrowLeft`, `Ctrl+M`, `Escape` then `Tab` - all left `document.activeElement` as
 * `textarea.xterm-helper-textarea`. A keyboard user who opened this pane could reach neither the
 * transcript, nor the composer, nor Settings. Only a mouse or a reload.
 *
 * **Shift+F6, and it toggles rather than jumps.** Two candidates had precedent in this same app,
 * both from Monaco: `Ctrl+M` (its "toggle tab moves focus") and `Shift+F6`.
 *
 * - `Ctrl+M` **is** a keystroke here: it is carriage return, byte 0x0D, the same thing `Enter` sends.
 *   Stealing it would take a real key away from the program to hand it to the chrome.
 * - `Shift+F6` costs the program `\x1b[17;2~`, a sequence essentially nothing binds. That is the
 *   trade, and it is the cheap side of it.
 *
 * It toggles "Tab moves focus" instead of jumping focus somewhere chosen here, because a jump has to
 * pick a destination and there is no right one: forward lands after the terminal and a `Shift+Tab`
 * back would re-enter the trap, so the user ping-pongs. A toggle hands `Tab` **and** `Shift+Tab` back
 * to the browser's own sequential navigation, which goes both ways and needs no DOM walking to be
 * correct. It is reversible with the same key, which is what keeps `Tab` available to the program.
 *
 * Everything else still reaches the PTY, deliberately and including `Escape` and `Ctrl+C`: a terminal
 * whose `Escape` did not reach `vim` would be broken in exchange for an escape hatch nobody needs
 * twice.
 */
function isFocusEscape(event: KeyboardEvent): boolean {
  return event.key === "F6" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

export const createXtermSink: TerminalSinkFactory = async (host, { cols, rows, describedBy, onTabMovesFocusChange }) => {
  const { Terminal: XTerm } = await import("@xterm/xterm");
  const fontFamily = fontFromDocument();
  // Before the constructor, which is where the cell size is measured. See `loadFont`.
  await loadFont(fontFamily);
  const term: Terminal = new XTerm({
    cols,
    rows,
    scrollback: 0,
    // No local echo anywhere in this file: §7.2 R2 says the PTY echoes and the tail writes the turn,
    // so a terminal that drew its own keystrokes would be showing input that may have been refused.
    convertEol: false,
    cursorBlink: true,
    allowProposedApi: false,
    fontFamily,
    fontSize: FONT_SIZE,
    fontWeightBold: FONT_WEIGHT_BOLD,
    theme: themeFromDocument(),
  });
  /**
   * Whether `Tab` currently moves focus instead of reaching the program. Off by default: a terminal
   * that could not send a tab would be a worse terminal than one you have to press a key to leave.
   */
  let tabMovesFocus = false;
  /**
   * Returning `false` is the whole mechanism: xterm's `_keyDown` bails **before** `cancel(event)`,
   * so the browser's own default runs - which for `Tab` is exactly the sequential focus move we
   * want, in whichever direction `Shift` says. Nothing here calls `preventDefault` on `Tab` for that
   * reason, and it does call it on `Shift+F6`, where Chrome's own F6 (move focus to the browser
   * chrome) would otherwise fire on top of ours.
   *
   * The handler also runs for `keyup`, and that matters rather than being tidiness: xterm's `_keyUp`
   * re-focuses the terminal unless the custom handler refuses the event, so an escape that only
   * answered `keydown` would be undone by the release of the same key.
   */
  term.attachCustomKeyEventHandler((event) => {
    if (isFocusEscape(event)) {
      event.preventDefault();
      // `repeat` is excluded from the *toggle* but not from the swallow: holding the key past the
      // autorepeat threshold would otherwise flip the mode once per repeat, so whether Tab escapes
      // would depend on how long a finger stayed down. One press, one flip.
      if (event.type === "keydown" && !event.repeat) {
        tabMovesFocus = !tabMovesFocus;
        onTabMovesFocusChange?.(tabMovesFocus);
      }
      return false;
    }
    if (tabMovesFocus && event.key === "Tab") return false;
    return true;
  });
  /*
    Said once at birth, so the thing describing this terminal cannot start out describing a
    different one. The mode lives in this closure and every new sink begins with it off, while the
    hint's state lives in a React hook that outlives a sink - so a rebuilt renderer would inherit a
    hint claiming `Tab` moves focus while this sink sends it to the child. Reporting the initial
    value costs a no-op `setState` and closes that gap by construction.
  */
  onTabMovesFocusChange?.(tabMovesFocus);
  term.open(host);
  // xterm's own textarea is the element that actually receives keystrokes, so that is what the
  // editor pane must focus - a wrapper `div` would swallow the focus and type nowhere.
  const textarea = host.querySelector<HTMLElement>(".xterm-helper-textarea");
  textarea?.setAttribute(TERMINAL_FOCUS_ATTR, "");
  // ...and it is also the element a screen reader describes when focus arrives, which is why the
  // escape is documented *here* and not only in the visible hint beside the screen.
  if (describedBy !== undefined) textarea?.setAttribute("aria-describedby", describedBy);

  return {
    write(bytes) {
      term.write(bytes);
    },
    /**
     * Reset **through the write queue**, not around it.
     *
     * `term.write()` is asynchronous by design - xterm buffers the bytes and parses them on its own
     * schedule - while `term.reset()` takes effect immediately. So a bare `reset()` clears the screen
     * *before* bytes still sitting in the parser are applied to it, and a re-attach's snapshot then
     * lands on top of the tail of the stream it was supposed to replace. Writing `ESC c` (RIS, a full
     * reset) puts the reset in the byte stream, where the parser applies it in order like everything
     * else - which is the only way to be sure it happens between the old bytes and the new ones.
     *
     * **The ordering half of this is not independently falsifiable.** Measured: swap `write(RIS)` for
     * `term.reset()` and the suite stays green, because xterm parses payloads this small before the next
     * frame arrives, so the race does not lose. Delete the reset entirely and
     * `e2e/terminal.spec.ts`'s "replaces the screen when a fresh snapshot arrives" fails - so the fact
     * that a reset happens is under test, and only its ordering against a full parser is not. Recorded
     * so nobody reads a passing suite as a reason to simplify this back.
     */
    reset() {
      term.write(RIS);
    },
    onData(handler) {
      const subscription = term.onData(handler);
      return () => subscription.dispose();
    },
    focus() {
      term.focus();
    },
    applyTheme() {
      term.options.theme = themeFromDocument();
      const next = fontFromDocument();
      // Only on a real change: assigning the same family is a no-op to xterm, but a *changed* one
      // re-measures the cell, and it must not do that against a font that is not in memory yet.
      if (next !== term.options.fontFamily) void loadFont(next).then(() => { term.options.fontFamily = next; });
    },
    naturalSize() {
      const element = term.element;
      if (!element) return { width: 0, height: 0 };
      return { width: element.offsetWidth, height: element.offsetHeight };
    },
    resize(nextCols, nextRows) {
      // Guarded, because xterm throws on a zero or negative grid and a pane that has not been laid
      // out measures as nothing. A terminal that is momentarily unmeasurable keeps its old size,
      // which is right: the alternative is a screen collapsing to one cell on every hidden tab.
      if (nextCols < 1 || nextRows < 1) return;
      if (term.cols === nextCols && term.rows === nextRows) return;
      term.resize(nextCols, nextRows);
    },
    dispose() {
      term.dispose();
    },
  };
};
