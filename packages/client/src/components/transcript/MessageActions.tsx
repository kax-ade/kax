import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy, Split, RotateCcw } from "lucide-react";
import type { BranchSide } from "@cadre/protocol";
import { useLocale, useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { buttonVariants } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { useBranchAction, useRewindAction } from "../branch/BranchContext.js";

/** Hover reveals reserved space, so message geometry never changes. Focus and touch retain access. */
const ACTION = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
);

export function MessageActions({
  messageId,
  side,
  text,
  align = "start",
  sentAt,
  details,
}: {
  messageId: string;
  side: BranchSide;
  /** What Copy copies, and what a user-side branch pre-fills. */
  text: string;
  /** The layout side: "end" under one of the reader's own prompts, "start" under the agent's. */
  align?: "start" | "end";
  sentAt?: string | undefined;
  details?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const sent = sentAt === undefined ? NaN : Date.parse(sentAt);
  const branch = useBranchAction();
  const rewind = useRewindAction();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copyState === "idle") return undefined;
    const timer = setTimeout(() => setCopyState("idle"), copyState === "failed" ? 3000 : 1500);
    return () => clearTimeout(timer);
  }, [copyState]);

  /*
    One string per button, used for **both** the tooltip and the accessible name, so the two can
    never disagree about what a control is called.

    The branch label is the long `messageActionUser` sentence on a prompt and the short
    `messageAction` on the answer, which is what the `title=` this replaces already did: on your own
    message branching also pre-fills the prompt to edit and resend, and that is a difference the
    reader has to be told before opening the dialog, not after.
  */
  const copyLabel =
    copyState === "copied"
      ? t("session.branch.copied")
      : copyState === "failed"
        ? t("session.branch.copyFailed")
        : t("session.branch.copy");
  const branchLabel = side === "user" ? t("session.branch.messageActionUser") : t("session.branch.messageAction");

  return (
    <div
      data-message-actions={side}
      className={cn(
        "group/actions flex min-h-6 items-center gap-0.5 text-xs text-muted-foreground",
        // `flex-wrap` so the row wraps rather than widening its message when a long, unbroken
        // prompt leaves it no room on a narrow pane.
        "flex-wrap",
        side === "user" ? "message-hover-only" : "opacity-100",
        align === "end" && "self-end",
      )}
    >
      {side === "user" && Number.isFinite(sent) ? (
        <Tooltip label={new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(sent)} anchorClassName="mr-1.5">
          <time data-message-sent dateTime={sentAt} className="tabular-nums">
            {new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(sent)}
          </time>
        </Tooltip>
      ) : null}
      {text === "" ? null : (
        <Tooltip label={copyLabel}>
          <button
            type="button"
            data-testid="message-copy"
            className={cn(ACTION, copyState === "failed" && "text-destructive hover:text-destructive")}
            aria-label={copyLabel}
            onClick={() => {
              const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
              if (!clipboard?.writeText) {
                setCopyState("failed");
                return;
              }
              void clipboard.writeText(text).then(
                () => setCopyState("copied"),
                () => setCopyState("failed"),
              );
            }}
          >
            {copyState === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
          </button>
        </Tooltip>
      )}
      {copyState === "failed" ? (
        <span role="alert" className="text-2xs text-destructive">
          {t("session.branch.copyFailed")}
        </span>
      ) : null}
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
      {side === "user" && rewind !== undefined && <Tooltip label={t("session.rewind.messageAction")}><button
        type="button" data-testid="message-rewind" className={ACTION} aria-label={t("session.rewind.messageAction")}
        onClick={() => rewind({ messageId, side, rewind: true })}><RotateCcw aria-hidden /></button></Tooltip>}
      {details ? <span data-response-details className="message-hover-only ml-2 flex min-w-0 flex-wrap items-center gap-1.5">{details}</span> : null}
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
