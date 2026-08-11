import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from "@cadre/protocol";
import { RadioRow } from "./RadioRow.js";

/**
 * The terminal-size vocabulary, in one place because **three surfaces now choose one** and §7.3 makes
 * the answer identical on all of them: size is a property of the *binding*, so entering PTY mode
 * (`EnterTerminalAction`), resizing a live one (`ChangeTerminalSizeAction`) and starting a session
 * already in a terminal (`SpawnModeChoice`) are three moments of the same decision. It moved out of
 * `SessionViewSwitch.tsx` when the spawn dialog needed it: a second list of presets would be a second
 * answer to a settled question, and the two would drift.
 */

/** A terminal size, in cells. The pair is the unit: `cols` alone is not a screen. */
export interface TerminalSize {
  cols: number;
  rows: number;
}

/**
 * The sizes on offer, and why it is a short list rather than two number fields.
 *
 * §7.3 makes the size a property of the **binding**: fixed when PTY mode is entered, with every
 * viewer letterboxing against it. So this is not a window setting to be nudged - it is a decision
 * taken once per binding, whose cost is a restart of the agent. A list of named sizes says that; a
 * pair of spinners invites the user to arrive at 143x37 by trial and error, at one T1 rebind per try.
 *
 * 80x24 first because it is the protocol's default (`DEFAULT_PTY_COLS`/`ROWS`) and the VT100 size
 * every CLI still lays out for. The rest are wider screens at the aspect ratios a real terminal
 * window tends to have; the daemon caps each axis at 1000, and nothing here is near that.
 */
export const TERMINAL_SIZES: readonly TerminalSize[] = [
  { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS },
  { cols: 100, rows: 30 },
  { cols: 120, rows: 36 },
  { cols: 160, rows: 48 },
];

/** The size a surface starts on when nothing else has been said - the protocol's own default. */
export const DEFAULT_TERMINAL_SIZE: TerminalSize = TERMINAL_SIZES[0]!;

/** Stable identity for one preset, so {@link RadioRow} can name the option it was given. */
function sizeId({ cols, rows }: TerminalSize): string {
  return `${cols}x${rows}`;
}

/** `120 × 36`, with a real multiplication sign - `120x36` reads as an identifier. */
export function sizeLabel({ cols, rows }: TerminalSize): string {
  return `${cols} × ${rows}`;
}

export function sameSize(a: TerminalSize | undefined, b: TerminalSize | undefined): boolean {
  return a !== undefined && b !== undefined && a.cols === b.cols && a.rows === b.rows;
}

/**
 * Pick one size (§7.3).
 *
 * A radio group, deliberately: one of a fixed set, chosen before anything happens. There is no
 * resize handle and nothing that tracks a drag anywhere in this component, because a control that
 * *looked* continuous would be a control that restarts the agent on every frame - and the design
 * settles that trade in the other direction, with viewers letterboxing rather than reflowing.
 *
 * `current` is the size the live binding is already running at, when this client knows it (it comes
 * off a `pty.snapshot`, the only frame that carries one). It is both marked in the list and appended
 * to it: a binding started elsewhere at a size that is not one of the presets must still be able to
 * say so, or the picker would report a size the session is not running at. At spawn there is no
 * `current` - nothing is running yet - which is exactly the case where nothing gets marked.
 */
export function TerminalSizeChoice({
  value,
  current,
  onChange,
}: {
  value: TerminalSize;
  current?: TerminalSize;
  onChange: (size: TerminalSize) => void;
}) {
  const options = TERMINAL_SIZES.some((size) => sameSize(size, current))
    ? TERMINAL_SIZES
    : [...TERMINAL_SIZES, ...(current ? [current] : [])].sort((a, b) => a.cols - b.cols || a.rows - b.rows);
  return (
    <RadioRow
      label="terminal size"
      onSelect={(id) => {
        const picked = options.find((size) => sizeId(size) === id);
        if (picked) onChange(picked);
      }}
      options={options.map((size) => {
        const selected = sameSize(size, value);
        return {
          id: sizeId(size),
          selected,
          // `bg-primary/10` is the tint this always wanted: a wash of the same accent the border is
          // drawn in, so the chosen size reads as chosen and not merely outlined. It used to be a flat
          // `bg-accent` because an alpha modifier emitted **no rule at all** against this palette's
          // `var(--x)` tokens - and `--accent` is the same value as the surface behind it, so the
          // "tint" was nothing. `tailwind.config.js` emits `color-mix()` now.
          className: selected
            ? "h-control rounded-md border border-primary bg-primary/10 px-2 text-xs font-medium text-foreground"
            : "h-control rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground",
          label: (
            <>
              {sizeLabel(size)}
              {sameSize(size, current) ? <span className="pl-1 text-[10px] opacity-70">(current)</span> : null}
            </>
          ),
        };
      })}
    />
  );
}
