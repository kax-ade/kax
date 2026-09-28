import { useEffect, useState } from "react";
import { Check, Copy, Split } from "lucide-react";
import type { BranchSide } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { buttonVariants } from "../ui/button.js";
import { useBranchAction } from "../branch/BranchContext.js";

/**
 * The icon row under a message: Copy, and "Branch in new chat" (#1027).
 *
 * Icons only, at the 24px an icon control takes here, each with its name as `aria-label` and
 * `title`. The row rests faint and comes up on hover or focus so a long transcript is not a column
 * of buttons; `pinned` keeps it up, for the round's answer, which is where the reader is.
 */
const ACTION = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
);

export function MessageActions({
  messageId,
  side,
  text,
  pinned = false,
  align = "start",
}: {
  messageId: string;
  side: BranchSide;
  /** What Copy copies, and what a user-side branch pre-fills. */
  text: string;
  pinned?: boolean;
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

  return (
    <div
      data-message-actions={side}
      className={cn(
        "flex items-center gap-0.5 transition-opacity",
        align === "end" && "self-end",
        pinned
          ? "opacity-100"
          : "opacity-0 group-hover/message:opacity-100 focus-within:opacity-100",
      )}
    >
      {text === "" ? null : (
        <button
          type="button"
          className={ACTION}
          aria-label={copied ? t("session.branch.copied") : t("session.branch.copy")}
          title={copied ? t("session.branch.copied") : t("session.branch.copy")}
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(
              () => setCopied(true),
              () => undefined,
            );
          }}
        >
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        </button>
      )}
      {branch === undefined ? null : (
        <button
          type="button"
          data-testid="message-branch"
          className={ACTION}
          aria-label={t("session.branch.messageAction")}
          title={side === "user" ? t("session.branch.messageActionUser") : t("session.branch.messageAction")}
          onClick={() =>
            branch({ messageId, side, ...(side === "user" && text !== "" ? { prefill: text } : {}) })
          }
        >
          <Split aria-hidden />
        </button>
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
