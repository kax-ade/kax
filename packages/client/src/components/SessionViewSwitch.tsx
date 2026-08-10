import { useState } from "react";
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from "@cadre/protocol";
import type { SessionViewKind } from "../workbench/sessionEditorInput.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

const LABELS: Record<SessionViewKind, string> = {
  chat: "Chat",
  terminal: "Terminal",
  diff: "Diff",
};

/**
 * The vendor as a person would write it. `Vendor` is a wire enum (`claude`, `codex`), and "claude
 * resumes this same conversation" in the middle of a sentence reads like a typo. Falls back to the
 * raw value so a vendor added later is named rather than blank.
 */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

/**
 * `chat | terminal | diff`, for one session.
 *
 * Each entry **opens or focuses that session's tab of that kind**, which is what "switching the
 * view" means once view kind is part of editor identity (§7.1): `matches()` compares
 * `(sessionId, kind)`, so a transcript and a terminal of one conversation are two editors on
 * purpose - that is what lets them sit side by side. There is nothing to switch *within* a tab.
 *
 * The current kind is always listed even when its own condition no longer holds. A terminal tab whose
 * binding has since gone back to `sdk`, or a diff tab whose worktree was removed, must still show the
 * reader where they are; dropping the entry they are looking at would leave a switch that disagrees
 * with the pane above it.
 */
export function SessionViewSwitch({
  current,
  kinds,
  onOpenView,
}: {
  current: SessionViewKind;
  /** The kinds this session can be looked at as, in render order. */
  kinds: readonly SessionViewKind[];
  onOpenView: (kind: SessionViewKind) => void;
}) {
  return (
    <div role="group" aria-label="session views" className="flex gap-0.5">
      {kinds.map((kind) => {
        const active = kind === current;
        return (
          <button
            key={kind}
            type="button"
            // `aria-current`, not `disabled`: the entry the reader is on has to stay reachable by
            // keyboard, and a disabled button is removed from the tab order.
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded bg-accent px-2 font-medium text-accent-foreground"
                : "rounded px-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            }
            onClick={() => onOpenView(kind)}
          >
            {LABELS[kind]}
          </button>
        );
      })}
    </div>
  );
}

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

/** `120 × 36`, with a real multiplication sign - `120x36` reads as an identifier. */
function sizeLabel({ cols, rows }: TerminalSize): string {
  return `${cols} × ${rows}`;
}

function sameSize(a: TerminalSize | undefined, b: TerminalSize | undefined): boolean {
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
 * say so, or the picker would report a size the session is not running at.
 */
function TerminalSizeChoice({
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
    <div role="radiogroup" aria-label="terminal size" className="flex flex-wrap gap-1">
      {options.map((size) => {
        const selected = sameSize(size, value);
        return (
          <button
            key={`${size.cols}x${size.rows}`}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(size)}
            // `bg-primary/10` is the tint this always wanted: a wash of the same accent the border
            // is drawn in, so the chosen size reads as chosen and not merely outlined. It used to be
            // a flat `bg-accent` because an alpha modifier emitted **no rule at all** against this
            // palette's `var(--x)` tokens - and `--accent` is the same value as the surface behind
            // it, so the "tint" was nothing. `tailwind.config.js` emits `color-mix()` now.
            className={
              selected
                ? "h-control rounded-md border border-primary bg-primary/10 px-2 text-xs font-medium text-foreground"
                : "h-control rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            }
          >
            {sizeLabel(size)}
            {sameSize(size, current) ? <span className="pl-1 text-[10px] opacity-70">(current)</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The consent that makes entering PTY mode legal (§7.1, §4.2).
 *
 * "Switch this tab to PTY" is two operations - a **T1 rebind**, which tears the agent process down
 * and starts the vendor CLI under a pseudo-terminal, and a view switch, which is free. The design is
 * explicit that "because it restarts the agent it cannot be a silent toggle", and the protocol
 * enforces it rather than trusting the client: `session.rebind` carries `acceptTier`, and the daemon
 * refuses anything costlier than the caller consented to. So a client that has not said this out
 * loud has no business sending `acceptTier: "T1"`.
 *
 * The three consequences listed are the ones a user cannot discover afterwards. The restart is
 * lossless (the vendor's own resume carries the conversation), but the other two are real
 * regressions that PTY mode accepts deliberately: approvals move inside the TUI, where
 * `PermissionPrompt` goes inert (§8.1), and structured events become turn-granular instead of
 * token-granular (§3.2), which is what makes the transcript lag the terminal.
 *
 * **The size is chosen here rather than on a second surface** (§7.3). It is a property of the binding
 * being created, fixed for its life, so the moment it can be chosen without costing anything is this
 * one - and a separate "and now pick a size" step would be a second consent dialog for one act. The
 * three consequences and the size are the same conversation: this is what your terminal will be.
 */
function EnterTerminalDialog({
  open,
  vendor,
  size,
  onSize,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  vendor: string;
  size: TerminalSize;
  onSize: (size: TerminalSize) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>Run this agent in a terminal?</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm text-muted-foreground">
          <p className="text-foreground">
            The agent process restarts. {VENDOR_LABELS[vendor] ?? vendor} resumes this same
            conversation natively, so nothing said in it is lost.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>Approvals move into the terminal. The Allow / Deny prompt here stops appearing.</li>
            <li>
              The transcript updates one turn at a time instead of token by token, so the terminal
              runs ahead of it.
            </li>
            <li>
              The size below is fixed for as long as this terminal runs, and everyone watching sees
              that same screen scaled to their pane. Changing it later restarts the agent again.
            </li>
          </ul>
          <div className="flex flex-col gap-1 pt-1">
            <span className="text-xs font-medium text-foreground">Terminal size</span>
            <TerminalSizeChoice value={size} onChange={onSize} />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={onConfirm}>Restart in a terminal at {sizeLabel(size)}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Changing the size of a terminal that is **already running** (§7.3, §4.1).
 *
 * Its own action, and its own consent, for the reason entering PTY mode has one: this is the same T1
 * rebind - the agent process is torn down and the vendor CLI comes back under a new pseudo-terminal
 * of the new size. Folding it into the view switch as a quiet dropdown would make a restart look like
 * a preference, which is precisely the shape §7.1 rules out ("because it restarts the agent it cannot
 * be a silent toggle").
 *
 * The current size is marked and cannot be confirmed: a rebind to the size already in effect would
 * restart the agent to change nothing, and the daemon would be right to do it.
 */
function ChangeTerminalSizeDialog({
  open,
  vendor,
  current,
  size,
  onSize,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  vendor: string;
  /** What the binding is running at, when this client has seen a snapshot. */
  current?: TerminalSize;
  size: TerminalSize;
  onSize: (size: TerminalSize) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const unchanged = sameSize(size, current);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>Restart the terminal at a different size?</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm text-muted-foreground">
          <p className="text-foreground">
            Changing the size restarts the agent process. {VENDOR_LABELS[vendor] ?? vendor} resumes
            this same conversation natively, so nothing said in it is lost - but whatever is on the
            screen now is gone, and the new terminal starts from a fresh one.
          </p>
          <p>
            The size belongs to the terminal, not to your window: everyone watching sees the same
            screen, scaled to fit their pane. That is why this is a restart and not a drag.
          </p>
          <div className="flex flex-col gap-1 pt-1">
            <span className="text-xs font-medium text-foreground">Terminal size</span>
            <TerminalSizeChoice value={size} current={current} onChange={onSize} />
          </div>
          {unchanged ? (
            <p className="text-xs">
              That is the size it is already running at. Choose another one, or cancel.
            </p>
          ) : null}
          {current === undefined ? (
            /*
              The honest version of "no current size". It is knowable only from a `pty.snapshot` (a
              terminal open in this window) or a `binding_changed` this client saw, so a session that
              was already in a terminal before this window connected has none - and then nothing here
              can tell a reader that the size they are picking is the one it is already on. Saying that
              is the difference between an informed restart and a silent no-op.
            */
            <p className="text-xs">
              This window has not seen this terminal&apos;s size - open the Terminal view to read it.
              Until then this restarts the agent even if you pick the size it is already running at.
            </p>
          ) : null}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={unchanged} onClick={onConfirm}>
            Restart at {sizeLabel(size)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The button that offers a size change, plus the consent it opens. Paired for the reason
 * {@link EnterTerminalAction} is: neither may be rendered without the other.
 *
 * The button names the current size when this client knows it, so the reader can see what they are
 * changing *from* without opening anything - and reads plainly as "size", never as a handle.
 */
export function ChangeTerminalSizeAction({
  vendor,
  current,
  onConfirm,
}: {
  vendor: string;
  current?: TerminalSize;
  onConfirm: (size: TerminalSize) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [size, setSize] = useState<TerminalSize>(current ?? TERMINAL_SIZES[0]!);
  return (
    <>
      <button
        type="button"
        className="rounded px-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        onClick={() => {
          // Opened afresh each time at the size the binding is actually on, so a reader who cancelled
          // on one choice does not reopen holding it - the dialog is a statement about *now*.
          setSize(current ?? TERMINAL_SIZES[0]!);
          setAsking(true);
        }}
      >
        {current ? `Size: ${sizeLabel(current)}…` : "Terminal size…"}
      </button>
      <ChangeTerminalSizeDialog
        open={asking}
        vendor={vendor}
        current={current}
        size={size}
        onSize={setSize}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          onConfirm(size);
        }}
      />
    </>
  );
}

/**
 * The button that starts that conversation, plus the dialog it opens.
 *
 * Kept together so no caller can render the action without the consent - the pairing *is* the rule
 * §7.1 states.
 */
export function EnterTerminalAction({
  vendor,
  onConfirm,
}: {
  vendor: string;
  /** The size chosen in the dialog, which the caller must pass on to the rebind (§7.3). */
  onConfirm: (size: TerminalSize) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [size, setSize] = useState<TerminalSize>(TERMINAL_SIZES[0]!);
  return (
    <>
      <button
        type="button"
        className="rounded px-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        onClick={() => {
          // Back to the default on every open, like the size action. A pane retargets to another
          // session by changing props rather than remounting (`workbench/panes.tsx`), so a choice
          // held across opens is one a reader made about a *different* conversation.
          setSize(TERMINAL_SIZES[0]!);
          setAsking(true);
        }}
      >
        Run in a terminal…
      </button>
      <EnterTerminalDialog
        open={asking}
        vendor={vendor}
        size={size}
        onSize={setSize}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          onConfirm(size);
        }}
      />
    </>
  );
}
