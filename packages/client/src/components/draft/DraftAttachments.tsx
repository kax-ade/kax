import { useId, useRef } from "react";
import { FileText, ImageIcon, Paperclip, X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import type { MessageKey } from "../../i18n/index.js";
import type { AttachBlocker, DraftAttachment } from "./draftAttach.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { Tooltip } from "../ui/tooltip.js";
import { isVideoReference } from "../transcript/videoReference.js";
import { VideoReferencePreview } from "../transcript/VideoReferencePreview.js";

/**
 * The paperclip, and the chips for what it has taken.
 *
 * Presentational: everything about *where the bytes go* lives in `draftAttach`, and everything about
 * *when* lives in `DraftPanel`'s send. This draws a button and a list.
 *
 * The chips sit above the field rather than below the control row, which is where the live session's
 * composer puts them - one shape for the two composers, since attaching to a chat that exists and to
 * one that does not is the same act from where the reader is sitting.
 */

/** The paperclip. Rendered into `DraftControls`' row, first, before the folder. */
export function AttachButton({
  blocker,
  disabled = false,
  onFiles,
}: {
  /** Why attaching is impossible, or `undefined` when it is not. */
  blocker: AttachBlocker | undefined;
  /** True while a send is in flight, which is a different thing from `blocker`. */
  disabled?: boolean;
  onFiles: (files: readonly File[]) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const reasonId = useId();
  /*
    The one line that explains a dead paperclip, in the same shape D7 gives a dead Send. Carried on
    the button itself rather than in the reason line below the card: the reason line is about why the
    *chat* cannot start, and a note there about attachments would be read as one more thing blocking
    Send when it is not - until files are actually held, at which point `DraftPanel` promotes it to
    exactly that.
  */
  const reason = blocker === undefined ? undefined : t(ATTACH_REASONS[blocker]);

  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const chosen = [...(event.target.files ?? [])];
          // Cleared so choosing the same file twice in a row fires `change` the second time too.
          event.target.value = "";
          if (chosen.length > 0) onFiles(chosen);
        }}
      />
      <Tooltip label={reason ?? t("spawn.draft.attachAria")}><button
        type="button"
        aria-label={t("spawn.draft.attachAria")}
        /*
          Blocked by `aria-disabled` rather than by `disabled`, and that is the whole point: a
          `disabled` button leaves the tab order, so the sentence explaining *why* it is dead is
          reachable by hovering a pointer over it and by nothing else. This one still takes focus and
          still announces its reason. The tooltip carries the reason for the pointer.

          Being in flight is different and stays a real `disabled`: there is no explanation owed, the
          state lasts seconds, and a focus stop that does nothing would be noise.
        */
        {...(reason === undefined ? {} : { "aria-describedby": reasonId })}
        disabled={disabled}
        aria-disabled={blocker !== undefined || undefined}
        onClick={() => {
          if (blocker !== undefined) return;
          input.current?.click();
        }}
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground",
          "disabled:pointer-events-none disabled:opacity-40",
          blocker === undefined
            ? "hover:bg-accent hover:text-foreground"
            : "cursor-default opacity-40",
          FOCUS_RING,
        )}
      >
        <Paperclip className="h-3.5 w-3.5" aria-hidden />
      </button></Tooltip>
      {reason === undefined ? null : (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}

/** What has been attached, as removable chips. Renders nothing when there is nothing. */
export function AttachmentChips({
  attachments,
  disabled = false,
  onRemove,
}: {
  attachments: readonly DraftAttachment[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  const t = useT();
  if (attachments.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1 px-3 pt-2" aria-label={t("spawn.draft.attachmentsAria")}>
      {attachments.map((attachment) => (
        <li
          key={attachment.id}
          className={cn("flex flex-wrap items-center gap-1 rounded-md bg-accent py-0.5 pl-1.5 pr-0.5 text-xs", attachment.file && isVideoReference(attachment.file) ? "max-w-[18rem]" : "max-w-[14rem]")}
        >
          {attachment.type === "image" ? (
            <ImageIcon className="h-3 w-3 shrink-0 opacity-70" aria-hidden />
          ) : (
            <FileText className="h-3 w-3 shrink-0 opacity-70" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
          <Tooltip label={t("spawn.draft.attachmentRemoveAria", { name: attachment.name })}><button
            type="button"
            aria-label={t("spawn.draft.attachmentRemoveAria", { name: attachment.name })}
            disabled={disabled}
            onClick={() => onRemove(attachment.id)}
            className={cn(
              "shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-40",
              HIT_TARGET_24,
              FOCUS_RING,
            )}
          >
            <X className="h-3 w-3" aria-hidden />
          </button></Tooltip>
          {attachment.file && isVideoReference(attachment.file) ? <VideoReferencePreview file={attachment.file} /> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * One key per reason the paperclip is dead.
 *
 * A table of `MessageKey`s rather than of sentences, for the reason every other module here gives: a
 * `const` of translated strings resolves at import and keeps whatever language was active then.
 */
export const ATTACH_REASONS: Record<AttachBlocker, MessageKey> = {
  folder: "spawn.draft.attachNoFolder",
  newWorktree: "spawn.draft.attachNewWorktree",
  unplaceable: "spawn.draft.attachUnplaceable",
};
