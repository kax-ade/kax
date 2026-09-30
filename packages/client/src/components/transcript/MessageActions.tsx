import { useEffect, useState } from "react";
import { Check, Copy, Split } from "lucide-react";
import type { BranchSide } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { buttonVariants } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { useBranchAction } from "../branch/BranchContext.js";

/**
 * The icon row under a message: Copy, and "Branch in new chat" (#1027).
 *
 * Icons only, at the 24px an icon control takes here, each with its name as `aria-label` and a real
 * tooltip (#1079).
 *
 * **The row is always drawn, on both sides** -- `opacity-0` holding it back until a hover was the
 * bug the owner reported, and it was the worst on the user side, where `MessageActions` is the only
 * thing under the prompt: nothing on screen hinted that a prompt has a Copy button at all (#1079).
 * What keeps a long transcript from becoming a column of shouting buttons is therefore no longer
 * *presence* but *weight*: the row rests at `muted-foreground` and lifts to `foreground` under the
 * pointer, which is the same quiet-then-sharp affordance the rest of the app's icon controls use.
 *
 * That is also why it must be `opacity-100` rather than merely not-hidden: the row has to occupy
 * its box from the first paint, because a row that appears on hover is a row that reflows the
 * message it belongs to at the exact moment the pointer arrives.
 */
const ACTION = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
);

export function MessageActions({
  messageId,
  side,
  text,
  align = "start",
}: {
  messageId: string;
  side: BranchSide;
  /** What Copy copies, and what a user-side branch pre-fills. */
  text: string;
  /** The layout side: "end" under one of the reader's own prompts, "start" under the agent's. */
  align?: "start" | "end";
}) {
  const t = useT();
  const branch = useBranchAction();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  /*
    One string per button, used for **both** the tooltip and the accessible name, so the two can
    never disagree about what a control is called.

    The branch label is the long `messageActionUser` sentence on a prompt and the short
    `messageAction` on the answer, which is what the `title=` this replaces already did: on your own
    message branching also pre-fills the prompt to edit and resend, and that is a difference the
    reader has to be told before opening the dialog, not after.
  */
  const copyLabel = copied ? t("session.branch.copied") : t("session.branch.copy");
  const branchLabel = side === "user" ? t("session.branch.messageActionUser") : t("session.branch.messageAction");

  return (
    <div
      data-message-actions={side}
      className={cn(
        "flex items-center gap-0.5",
        // `flex-wrap` so the row wraps rather than widening its message when a long, unbroken
        // prompt leaves it no room on a narrow pane.
        "flex-wrap",
        // No `transition-opacity` and no hover gate: the row never changes opacity now. What marks
        // the hover is the controls' own `hover:text-foreground` above.
        "opacity-100",
        align === "end" && "self-end",
      )}
    >
      {text === "" ? null : (
        <Tooltip label={copyLabel}>
          <button
            type="button"
            data-testid="message-copy"
            className={ACTION}
            aria-label={copyLabel}
            onClick={() => {
              void navigator.clipboard?.writeText(text).then(
                () => setCopied(true),
                () => undefined,
              );
            }}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          </button>
        </Tooltip>
      )}
      {branch === undefined ? null : (
        <Tooltip label={branchLabel}>
          <button
            type="button"
            data-testid="message-branch"
            className={ACTION}
            aria-label={branchLabel}
            onClick={() =>
              branch({ messageId, side, ...(side === "user" && text !== "" ? { prefill: text } : {}) })
            }
          >
            <Split aria-hidden />
          </button>
        </Tooltip>
      )}
    </div>
  );
}

/** The text parts of a message's content, joined: what Copy copies. */
export function messageText(content: readonly unknown[]): string {
  return content
    .map((part) => {
      const p = part as { type?: unknown; text?: unknown };
      return p.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .filter((text) => text.trim() !== "")
    .join("\n\n");
}
