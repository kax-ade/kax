/**
 * A video in the chat, played in place (#1377).
 *
 * The bytes take the same road as an image's (`source.ts`): read from the **session's machine**
 * through the daemon under the viewer's role, typed by the extension allowlist, and handed to the
 * element as a `blob:` URL. Never `file://`, never a network URL. The shipped CSP admits that with
 * `media-src blob:` and nothing wider (`src-tauri/tauri.conf.json`, asserted by `e2e/csp.spec.ts`).
 *
 * # The webview's own controls, plus loop
 *
 * Play, pause, seeking, volume and full screen are the native `controls`: they are keyboard- and
 * screen-reader-accessible in every webview this app runs in, and a hand-made bar would be a worse
 * copy of them. Loop is the one thing they do not offer visibly (Chromium hides it in a context
 * menu), so it is a toggle button on the tile, pressed state and all.
 *
 * # Nothing plays on its own
 *
 * No `autoplay`: a transcript that starts making noise as it scrolls past is the wrong default, and
 * a chat can hold several. `preload="metadata"` is moot for a `blob:` (the bytes are already here)
 * but states the intent. A GIF is an image, not a video, and animates as one in `ChatImageTile`.
 *
 * # Same box as an image
 *
 * The frame is the inline image tile's (`h-60`), so a video arriving never moves the transcript
 * under the reader, and its loading and error states are {@link TileStatus}, word for word.
 */

import { TileFileActions } from "./TileFileActions.js";
import { Repeat } from "lucide-react";
import { useState } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { FRAME, TileStatus, retryable, useFailureText, type TileSize } from "./ChatImages.js";
import { useImage, type GalleryImage } from "./source.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

export function ChatVideo({
  video,
  size = "inline",
  quiet = false,
}: {
  video: GalleryImage;
  size?: Exclude<TileSize, "thumb">;
  /**
   * For a video an answer only *named* (`MentionedVideos.tsx`): a failure is one small line under
   * the words rather than a tile-sized error, because nobody asked for a picture there.
   */
  quiet?: boolean;
}) {
  const t = useT();
  const failureText = useFailureText();
  const [attempt, setAttempt] = useState(0);
  const [loop, setLoop] = useState(false);
  const state = useImage(video.source, attempt);
  const label = t("session.images.video", { name: video.alt || video.name });

  if (quiet && state.status === "error") {
    return (
      <FilePathTooltip
        label={video.source.kind === "file" ? `${video.source.path} - ${state.detail}` : state.detail}
        anchorClassName="max-w-full"
      >
        <span
          data-chat-video="error"
          data-chat-video-quiet=""
          className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground"
        >
          <span className="truncate">{failureText(state, video.machineName ?? "", "video")}</span>
          {retryable(state.reason) ? (
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className={cn("rounded-sm text-foreground underline underline-offset-2", FOCUS_RING)}
            >
              {t("session.images.retry")}
            </button>
          ) : null}
        </span>
      </FilePathTooltip>
    );
  }

  return (
    <span
      data-chat-video={state.status}
      className={cn(
        "group relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted align-top",
        FRAME[size],
      )}
    >
      {state.status === "ready" ? (
        <>
          <video
            src={state.image.url}
            controls
            playsInline
            preload="metadata"
            loop={loop}
            aria-label={label}
            data-chat-video-element=""
            onError={() => state.markBroken("unplayable")}
            className="block h-full max-w-full bg-black object-contain"
          />
          <Tooltip label={t("session.images.loop")} anchorClassName="absolute right-1 top-1"><Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={() => setLoop((value) => !value)}
            aria-label={t("session.images.loop")}
            aria-pressed={loop}
            data-chat-video-loop={loop ? "on" : "off"}
            className={cn(
              // Opaque and bordered, like the image tile's panel button: it sits on the picture. Kept
              // visible while pressed, so a looping video says so without a hover.
              "w-7 border border-border px-0 shadow-md transition-opacity group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100",
              loop
                ? "bg-primary text-primary-foreground opacity-100 hover:bg-primary"
                : "bg-background text-foreground opacity-0 hover:bg-background",
            )}
          >
            <Repeat aria-hidden />
          </Button></Tooltip>
          <TileFileActions source={video.source} />
        </>
      ) : (
        <TileStatus
          state={state}
          name={video.name}
          path={video.source.kind === "file" ? video.source.path : undefined}
          machine={video.machineName ?? ""}
          size={size}
          loading={t("session.images.loadingVideo")}
          media="video"
          onRetry={() => setAttempt((n) => n + 1)}
        />
      )}
    </span>
  );
}
