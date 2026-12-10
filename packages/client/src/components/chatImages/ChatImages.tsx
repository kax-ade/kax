/**
 * Images in the chat: a tile that draws one, a strip that draws a turn's, and the lightbox both open.
 *
 * # Two actions, deliberately apart
 *
 * Clicking an image opens it **larger, over the app** — the lightbox. Opening it in a tab
 * is a separate, named button on the tile and in the lightbox, because the two answer different
 * questions: "let me look at this properly" is momentary and should cost nothing to leave, while a
 * tab is a thing the reader decided to keep beside the conversation.
 *
 * # No layout jump
 *
 * A tile's height is fixed by its size (`h-60` inline, `h-44` in an answer's row, `h-24` in the
 * strip) before a byte has arrived, and the image is contained inside it at its own aspect ratio,
 * never upscaled. The loading, error and drawn states are all the same box, so an image arriving
 * never moves the transcript under the reader.
 */

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ChevronLeft, ChevronRight, Download, Image as ImageIcon, ImageOff, Maximize2, Minimize2, PanelRight, X } from "lucide-react";
import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING, FOCUS_RING_ALWAYS } from "../ui/focus.js";
import { pinned, useImage, type GalleryImage, type ImageFailure, type ImageState, type LoadedImage } from "./source.js";
import { openImageInPanel } from "./openImageInPanel.js";
import { DragSpacer } from "../chrome/DragSpacer.js";
import { WindowControls } from "../chrome/WindowControls.js";
import { MAC_TITLE_BAR_HEIGHT, useWindowChrome } from "../../platform/windowChrome.js";
import { TAB_HEIGHT } from "../../workbench/chrome.js";
import { useImageContextMenu } from "./imageContextActions.js";
import { GifPlayer, useAnimatedGif } from "./ChatGif.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

export type TileSize = "inline" | "thumb" | "row";

export const FRAME: Record<TileSize, string> = {
  inline: "h-60 min-w-40 max-w-full",
  thumb: "h-24 min-w-24 max-w-64",
  /**
   * A tile in an answer's image row (#1381). The tiles **share** the line (`flex-1 basis-0`) rather
   * than taking their pictures' widths, so three screenshots fit across a chat column instead of
   * wrapping one per line at the inline tile's height; 11rem is where a line gives up and wraps
   * (or the whole width, in a column narrower than that), and `max-w-96` stops a last tile alone
   * on its line stretching across the column.
   */
  row: "h-44 min-w-[min(11rem,100%)] max-w-96 flex-1 basis-0",
};

/** What a tile shows, for the words of its failures: a missing MP4 is not a missing image. */
export type TileMedia = "image" | "video";

/** The words for a failure, with the machine named where it matters. Shared with `ChatVideo`. */
export function useFailureText(): (
  state: Extract<ImageState, { status: "error" }>,
  machine: string,
  media?: TileMedia,
) => string {
  const t = useT();
  return (state, machine, media = "image") => {
    const video = media === "video";
    switch (state.reason) {
      case "denied":
        return video ? t("session.images.videoDenied", { machine }) : t("session.images.denied", { machine });
      case "missing":
        return video ? t("session.images.videoMissing", { machine }) : t("session.images.missing", { machine });
      case "tooLarge":
        return t("session.images.tooLarge");
      case "unavailable":
        return video ? t("session.images.videoUnavailable") : t("session.images.unavailable");
      case "timedOut":
        return t("session.images.timedOut", { machine });
      case "unplayable":
        return t("session.images.unplayable");
      case "failed":
        return video ? t("session.images.videoFailed") : t("session.images.failed");
    }
  };
}

/** The failures a second read may cure: the machine was away or slow, or the read went wrong. */
export function retryable(reason: ImageFailure): boolean {
  return reason === "unavailable" || reason === "timedOut" || reason === "failed";
}

/**
 * One image in the chat.
 *
 * `onOpen` is the lightbox; `onOpenInPanel` opens a tab. Both are the caller's, because the
 * caller knows the gallery the image belongs to.
 */
export function ChatImageTile({
  image,
  size,
  onOpen,
  onOpenInPanel,
  onLoaded,
}: {
  image: GalleryImage;
  size: TileSize;
  onOpen: () => void;
  /** Handed the image pinned to the version this tile drew. */
  onOpenInPanel?: (image: GalleryImage) => void;
  /** The version this tile drew, so the gallery's lightbox can show the same one. */
  onLoaded?: (loaded: LoadedImage) => void;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const state = useImage(image.source, attempt);
  const ready = state.status === "ready" ? state.image : undefined;
  const contextMenu = useImageContextMenu(image, ready);
  useEffect(() => {
    if (ready !== undefined) onLoaded?.(ready);
    // Once per drawn version; the callback is the gallery's and may be a fresh closure per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on what was drawn, not on the closure
  }, [ready]);
  const label = image.alt || image.name;
  const machine = image.machineName ?? "";
  const gif = useAnimatedGif(ready);
  const picture =
    state.status === "ready" ? (
      <button
        type="button"
        data-chat-image-open=""
        onClick={onOpen}
        onContextMenu={(event) => contextMenu(event, undefined, onOpenInPanel && ready
          ? () => onOpenInPanel(pinned(image, ready))
          : undefined)}
        aria-label={t("session.images.open", { name: label })}
        // The whole tile in a row, whose tiles are wider than their pictures: a click beside the
        // picture is still a click on it. Focus indication is drawn on the outer rounded tile.
        className={cn(
          "flex max-w-full items-center justify-center outline-none",
          size !== "thumb" && "h-full",
          size === "row" && "w-full",
        )}
      >
        <img
          src={state.image.url}
          alt={label}
          draggable={false}
          data-chat-image-img=""
          onError={() => state.markBroken()}
          className={cn(
            "block max-w-full object-contain",
            size === "thumb" ? "max-h-[calc(6rem-2px)]" : "max-h-full",
          )}
        />
      </button>
    ) : null;

  return (
    <span
      data-chat-image={state.status}
      data-chat-image-size={size}
      className={cn(
        "group relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted align-top transition-[filter,opacity] hover:brightness-95 dark:hover:brightness-105 has-[[data-chat-image-open]:focus-visible]:brightness-95 dark:has-[[data-chat-image-open]:focus-visible]:brightness-105 has-[[data-chat-image-open]:active]:opacity-85",
        size === "thumb" && state.status === "ready" ? "max-h-24 min-w-20 max-w-64 self-start" : FRAME[size],
        // Room for the GIF's control bar under a small picture: its seek bar needs a usable length.
        gif !== undefined && size === "inline" && "min-w-60",
      )}
    >
      {state.status === "ready" ? (
        <>
          {gif !== undefined && state.image.bytes !== undefined ? (
            // An animated GIF gets a video's controls; anything the player cannot draw is `picture`.
            <GifPlayer
              bytes={state.image.bytes}
              gif={gif}
              label={label}
              size={size}
              onOpen={onOpen}
              onContextMenu={(event) => contextMenu(event, undefined, onOpenInPanel && ready
                ? () => onOpenInPanel(pinned(image, ready))
                : undefined)}
              fallback={picture}
            />
          ) : (
            picture
          )}
          {onOpenInPanel ? (
            <Tooltip label={t("common.contextMenu.openTab")} anchorClassName="absolute right-1 top-1"><Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => onOpenInPanel(pinned(image, ready))}
              aria-label={t("common.contextMenu.openTab")}
              data-chat-image-panel=""
              className={cn(
                // Opaque and bordered: it sits on the picture, whose colours are anyone's.
                "w-7 border border-border bg-background px-0 text-foreground opacity-0 shadow-md transition-opacity hover:bg-background group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100",
              )}
            >
              <PanelRight aria-hidden />
            </Button></Tooltip>
          ) : null}
        </>
      ) : (
        <TileStatus
          state={state}
          name={image.name}
          path={image.source.kind === "file" ? image.source.path : undefined}
          machine={machine}
          size={size}
          loading={t("session.images.loading")}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      )}
    </span>
  );
}

/**
 * A tile that is not drawing yet: loading, or the reason it cannot. Shared by the image and the
 * video tile (`ChatVideo.tsx`), so both say the same things the same way in the same box.
 */
export function TileStatus({
  state,
  name,
  path,
  machine,
  size,
  loading,
  media = "image",
  onRetry,
}: {
  state: Exclude<ImageState, { status: "ready" }>;
  name: string;
  /** The full path a file source was looked for at, shown in place of the name (#1374). */
  path?: string;
  machine: string;
  size: TileSize;
  /** The words a screen reader hears while it loads: "Loading image", "Loading video". */
  loading: string;
  media?: TileMedia;
  onRetry: () => void;
}) {
  const t = useT();
  const failureText = useFailureText();
  if (state.status === "loading") {
    return (
      <span role="status" className="flex flex-col items-center gap-1 px-2 text-xs text-muted-foreground">
        <ImageIcon aria-hidden className="h-4 w-4 animate-pulse motion-reduce:animate-none" />
        <span className="sr-only">{loading}</span>
      </span>
    );
  }
  const detailTooltip = name + (state.detail ? ` - ${state.detail}` : "");
  return (
    <span
      role="alert"
      className="flex max-w-full flex-col items-center gap-1 px-2 text-center text-xs text-destructive"
    >
      {size === "thumb" ? (
        <Tooltip label={detailTooltip}>
          <ImageOff aria-hidden className="h-4 w-4 shrink-0" />
        </Tooltip>
      ) : (
        <ImageOff aria-hidden className="h-4 w-4 shrink-0" />
      )}
      {/* Capped, so a long reason wraps inside a tile-sized box instead of widening the tile. */}
      {size === "thumb" ? (
        <span className="sr-only">{failureText(state, machine, media)}</span>
      ) : (
        <Tooltip label={detailTooltip}>
          <span className="line-clamp-3 max-w-64">{failureText(state, machine, media)}</span>
        </Tooltip>
      )}
      {/* The full path a file was looked for at, not only its name (#1374): "cannot find this
          image" is only actionable when it says where it looked. */}
      {size !== "thumb" ? (
        <FilePathTooltip label={path ?? name} anchorClassName="max-w-full">
          <span
            data-chat-image-path=""
            className="line-clamp-2 max-w-full break-all font-mono text-2xs text-muted-foreground"
          >
            {path ?? name}
          </span>
        </FilePathTooltip>
      ) : null}
      {retryable(state.reason) ? (
        <button
          type="button"
          onClick={onRetry}
          className={cn("rounded-sm text-xs text-foreground underline underline-offset-2", FOCUS_RING)}
        >
          {t("session.images.retry")}
        </button>
      ) : null}
    </span>
  );
}

/**
 * A row of images sharing one lightbox, so the arrow keys walk between them.
 *
 * Used for a turn's generated images (the per-turn summary) and for the images a person attached.
 */
export function ImageStrip({
  images,
  size = "thumb",
  label,
  className,
}: {
  images: readonly GalleryImage[];
  size?: TileSize;
  label: string;
  className?: string;
}) {
  return (
    <MediaRow
      items={images.map((image) => ({ kind: "image", image }))}
      size={size}
      label={label}
      className={className}
    />
  );
}

/** One thing in a {@link MediaRow}: an image the lightbox walks, or anything else drawn in its place. */
export type MediaRowItem =
  | { kind: "image"; image: GalleryImage }
  /** A video with its own player, or an image this surface will not read (a remote one). */
  | { kind: "other"; key: string; node: ReactNode };

/**
 * Tiles side by side, wrapping when the row runs out of width, with one lightbox for the images.
 *
 * The lightbox walks the **images only**, in row order: a video keeps its own player and its own
 * full-screen control, and a remote image that has not been fetched has nothing to show larger.
 * Both still sit in the row where the author put them.
 */
export function MediaRow({
  items,
  size = "row",
  label,
  className,
}: {
  items: readonly MediaRowItem[];
  size?: TileSize;
  label: string;
  className?: string;
}) {
  const [open, setOpen] = useState<number | undefined>(undefined);
  // What each tile drew, by tile, so the lightbox walks the same versions the row shows.
  const drawn = useRef(new Map<string, LoadedImage>());
  if (items.length === 0) return null;
  // The same file shown twice in one row is two tiles, each with its own drawn version. A tile is
  // therefore named by its image's key *and* which occurrence of it it is - a pair, so no path can
  // forge another tile's name. Occurrences count from the start, so a row that grows at the end
  // keeps the names, and the tiles, it already drew.
  const seen = new Map<string, number>();
  const tiles = items.map((item) => {
    if (item.kind === "other") return item;
    const repeat = seen.get(item.image.key) ?? 0;
    seen.set(item.image.key, repeat + 1);
    return { ...item, tile: JSON.stringify([item.image.key, repeat]) };
  });
  const gallery = tiles.flatMap((tile) => (tile.kind === "image" ? [tile] : []));
  const shown = gallery.map(({ image, tile }) => pinned(image, drawn.current.get(tile)));
  return (
    <div role="group" aria-label={label} data-image-strip="" className={cn("flex flex-wrap gap-2", className)}>
      {tiles.map((item) => {
        if (item.kind === "other") return <Fragment key={`other:${item.key}`}>{item.node}</Fragment>;
        const index = gallery.indexOf(item);
        return (
          <ChatImageTile
            key={item.tile}
            image={item.image}
            size={size}
            onOpen={() => setOpen(index)}
            onOpenInPanel={(at) => void openImageInPanel(at)}
            onLoaded={(loaded) => drawn.current.set(item.tile, loaded)}
          />
        );
      })}
      <ImageLightbox images={shown} index={open} onIndexChange={setOpen} />
    </div>
  );
}

/** One image with its own lightbox — a markdown image in the middle of a paragraph. */
export function SingleImage({ image }: { image: GalleryImage }) {
  const [open, setOpen] = useState<number | undefined>(undefined);
  const [drawn, setDrawn] = useState<LoadedImage | undefined>(undefined);
  return (
    <>
      <ChatImageTile
        image={image}
        size="inline"
        onOpen={() => setOpen(0)}
        onOpenInPanel={(at) => void openImageInPanel(at)}
        onLoaded={setDrawn}
      />
      <ImageLightbox images={[pinned(image, drawn)]} index={open} onIndexChange={setOpen} />
    </>
  );
}

/**
 * The larger view: over the app, fit to the window, and gone on `Escape` or a click beside it.
 *
 * Radix's dialog supplies the focus trap and `Escape`. Built on the primitive rather than on
 * `ui/dialog.tsx`'s `DialogContent`, whose centred card geometry and entrance animation are the
 * opposite of a full-window viewer; the one thing that wrapper adds — returning focus to the control
 * that opened it — is repeated here for the same reason it exists there.
 */
export function ImageLightbox({
  images,
  index,
  onIndexChange,
}: {
  images: readonly GalleryImage[];
  /** The image on screen, or `undefined` when closed. */
  index: number | undefined;
  onIndexChange: (index: number | undefined) => void;
}) {
  const t = useT();
  const chrome = useWindowChrome();
  const failureText = useFailureText();
  const opener = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [actual, setActual] = useState(false);
  const open = index !== undefined && images[index] !== undefined;
  const current = open ? images[index] : undefined;
  const state = useImage(current?.source);
  const contextMenu = useImageContextMenu(current, state.status === "ready" ? state.image : undefined);
  const count = images.length;

  // A different image starts fitted: "actual size" was a choice about the previous one.
  useEffect(() => setActual(false), [index]);

  const step = useCallback(
    (by: number) => {
      if (index === undefined || count < 2) return;
      onIndexChange((index + by + count) % count);
    },
    [index, count, onIndexChange],
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      step(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      step(-1);
    }
  };

  // A click on the backdrop *inside* the content box — beside the image, not on it — closes too.
  const onBackdrop = (event: MouseEvent) => {
    if (event.target === event.currentTarget) onIndexChange(undefined);
  };

  const save = async () => {
    if (state.status !== "ready" || state.image.bytes === undefined || current === undefined) return;
    const { saveStudioExport } = await import("../../platform/studio-export.js");
    await saveStudioExport(current.name, state.image.mime, state.image.bytes);
  };

  const label = current ? current.alt || current.name : "";

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => (next ? undefined : onIndexChange(undefined))}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/85" />
        <DialogPrimitive.Popup
          data-image-lightbox=""
          aria-describedby={undefined}
          onKeyDown={onKeyDown}
          initialFocus={() => {
            const active = document.activeElement;
            opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
            // Close, not whichever control happens to be first: the first is a different one
            // depending on whether the image has loaded, and Escape/Close is what a viewer is for.
            return closeRef.current;
          }}
          finalFocus={() => {
            const target = opener.current;
            return target?.isConnected ? target : true;
          }}
          className="fixed inset-0 z-50 flex flex-col text-white outline-none"
        >
          {chrome.active && !chrome.fullscreen ? (
            // The full-window dialog covers the app's caption buttons. Keep drawn controls usable
            // inside the dialog; on macOS AppKit still owns the original top-left traffic lights.
            <div
              data-lightbox-window-chrome=""
              className={cn("flex shrink-0 items-stretch text-white", !chrome.native && "border-b border-white/10 bg-black/90")}
              style={{ height: chrome.native ? MAC_TITLE_BAR_HEIGHT : TAB_HEIGHT }}
            >
              {!chrome.native ? <WindowControls side="left" tone="lightbox" /> : null}
              <DragSpacer drag={!chrome.native} />
              {!chrome.native ? <WindowControls side="right" tone="lightbox" /> : null}
            </div>
          ) : null}
          <div data-lightbox-toolbar="" className={cn("flex h-12 shrink-0 items-center gap-2 px-3", chrome.active && !chrome.native && !chrome.fullscreen && "mt-2")}>
            <DialogPrimitive.Title className="min-w-0 flex-1 truncate text-sm font-medium">
              {label}
            </DialogPrimitive.Title>
            {count > 1 && index !== undefined ? (
              <span data-lightbox-position="" className="shrink-0 text-xs text-white/70">
                {t("session.images.lightboxPosition", { index: index + 1, count })}
              </span>
            ) : null}
            <LightboxButton
              label={actual ? t("session.images.fitToWindow") : t("session.images.actualSize")}
              pressed={actual}
              disabled={state.status !== "ready"}
              onClick={() => setActual((value) => !value)}
            >
              {actual ? <Minimize2 aria-hidden className="h-4 w-4" /> : <Maximize2 aria-hidden className="h-4 w-4" />}
            </LightboxButton>
            {state.status === "ready" && state.image.bytes !== undefined ? (
              <LightboxButton label={t("session.images.download")} onClick={() => void save()}>
                <Download aria-hidden className="h-4 w-4" />
              </LightboxButton>
            ) : null}
            {current ? (
              <LightboxButton
                label={t("common.contextMenu.openTab")}
                data-lightbox-panel=""
                onClick={() => {
                  onIndexChange(undefined);
                  void openImageInPanel(current);
                }}
              >
                <PanelRight aria-hidden className="h-4 w-4" />
              </LightboxButton>
            ) : null}
            <DialogPrimitive.Close render={
              <LightboxButton ref={closeRef} label={t("session.images.close")} tooltip={false}>
                <X aria-hidden className="h-4 w-4" />
              </LightboxButton>
            } />
          </div>
          <div
            data-lightbox-stage=""
            onClick={onBackdrop}
            className={cn(
              "relative min-h-0 flex-1 px-14 pb-6",
              actual ? "overflow-auto" : "flex items-center justify-center overflow-hidden",
            )}
          >
            {state.status === "ready" ? (
              <img
                src={state.image.url}
                alt={label}
                data-lightbox-image=""
                onContextMenu={(event) => contextMenu(event, opener.current, () => {
                  if (!current) return;
                  onIndexChange(undefined);
                  void openImageInPanel(pinned(current, state.image));
                })}
                data-lightbox-zoom={actual ? "actual" : "fit"}
                onError={() => state.markBroken()}
                onClick={() => setActual((value) => !value)}
                className={cn(
                  actual ? "m-auto block max-w-none cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in object-contain",
                )}
              />
            ) : state.status === "loading" ? (
              <span role="status" className="text-xs text-white/70">
                {t("session.images.loading")}
              </span>
            ) : (
              <span role="alert" className="text-sm text-white">
                {failureText(state, current?.machineName ?? "")}
              </span>
            )}
            {count > 1 ? (
              <>
                <LightboxButton
                  label={t("session.images.previous")}
                  onClick={() => step(-1)}
                  anchorClassName="absolute left-2 top-1/2 -translate-y-1/2"
                >
                  <ChevronLeft aria-hidden className="h-5 w-5" />
                </LightboxButton>
                <LightboxButton
                  label={t("session.images.next")}
                  onClick={() => step(1)}
                  anchorClassName="absolute right-2 top-1/2 -translate-y-1/2"
                >
                  <ChevronRight aria-hidden className="h-5 w-5" />
                </LightboxButton>
              </>
            ) : null}
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * An icon button on the lightbox's black stage.
 *
 * Its own recipe rather than `Button variant="ghost"`: the stage is black in every theme — an image
 * viewer is judged against the picture, not the palette — so the theme's accent wash would be a
 * light-theme grey on black. White at two opacities is the whole palette here.
 */
const LightboxButton = forwardRef<
  HTMLButtonElement,
  {
    label: string;
    pressed?: boolean;
    tooltip?: boolean;
    anchorClassName?: string;
    className?: string;
    children: ReactNode;
  } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "title">
>(function LightboxButton({ label, pressed, tooltip = true, anchorClassName, className, children, ...rest }, ref) {
  const button = (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/15 hover:text-white focus-visible:bg-white/15 focus-visible:text-white active:bg-white/25 disabled:pointer-events-none disabled:opacity-40",
        FOCUS_RING_ALWAYS,
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
  return tooltip ? <Tooltip label={label} anchorClassName={anchorClassName}>{button}</Tooltip> : button;
});
