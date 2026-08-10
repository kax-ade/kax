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
 */
function EnterTerminalDialog({
  open,
  vendor,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  vendor: string;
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
              The terminal is fixed at {DEFAULT_PTY_COLS}&times;{DEFAULT_PTY_ROWS} and viewers
              letterbox; changing the size restarts the agent again.
            </li>
          </ul>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={onConfirm}>Restart in a terminal</Button>
        </div>
      </DialogContent>
    </Dialog>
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
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <button
        type="button"
        className="rounded px-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        onClick={() => setAsking(true)}
      >
        Run in a terminal…
      </button>
      <EnterTerminalDialog
        open={asking}
        vendor={vendor}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          onConfirm();
        }}
      />
    </>
  );
}
