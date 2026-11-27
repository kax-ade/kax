import { Copy, Download, FolderOpen, PanelRight, Paperclip } from "lucide-react";
import { useFileLinkHost } from "../transcript/fileLinks.js";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { TFunction } from "i18next";
import type { ContentAction } from "../ContentContextMenu.js";
import { openImageInPanel } from "./openImageInPanel.js";
import { pinned, type GalleryImage, type LoadedImage } from "./source.js";

interface ImageTarget {
  image: GalleryImage;
  loaded?: LoadedImage | undefined;
  nativeReveal?: (() => Promise<void>) | undefined;
  origin?: HTMLElement | null;
  open?: () => void | Promise<void>;
}

// React tiles know the original file and its displayed version; the document menu sees only a URL.
const targets = new WeakMap<Event, ImageTarget>();

export function useImageContextMenu(image?: GalleryImage, loaded?: LoadedImage) {
  const host = useFileLinkHost();
  return (event: ReactMouseEvent<HTMLElement>, origin?: HTMLElement | null, open?: () => void | Promise<void>) => {
    if (!image || !loaded) return;
    const source = image.source;
    const native = host?.native;
    const nativeReveal = source.kind === "file" && native && native.unavailable === undefined &&
      host?.machineId.toLowerCase() === source.machineId.toLowerCase()
      ? () => native.reveal(source.path)
      : undefined;
    targets.set(event.nativeEvent, { image: pinned(image, loaded), loaded, nativeReveal, origin: origin ?? event.currentTarget, open });
  };
}

function attachmentField(origin: HTMLElement): HTMLTextAreaElement | undefined {
  const pane = origin.closest("[data-session-panel]");
  if (!pane?.isConnected) return undefined;
  const fields = [...pane.querySelectorAll<HTMLTextAreaElement>(
    "textarea[data-cadre-attach-images]:not([disabled]):not([readonly])",
  )].filter((field) => field.getClientRects().length > 0 && !field.closest("[hidden],[inert]"));
  // Never guess which draft to modify when there are multiple visible chats.
  return fields.length === 1 ? fields[0] : undefined;
}

async function imageBlob(url: string, loaded?: LoadedImage): Promise<Blob> {
  if (loaded?.bytes) {
    return new Blob([new Uint8Array(loaded.bytes)], { type: loaded.mime });
  }
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) throw new Error("The source did not return an image");
  return blob;
}

async function png(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image conversion is unavailable");
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("Image conversion failed")), "image/png");
    });
  } finally {
    bitmap.close();
  }
}

function domImage(target: HTMLElement): ImageTarget | undefined {
  if (!(target instanceof HTMLImageElement) || !target.naturalWidth) return undefined;
  if (!target.matches("[data-chat-image-img], [data-lightbox-image], [data-image-pane-img], [data-markdown-image]")) {
    return undefined;
  }
  const url = target.currentSrc || target.src;
  if (!/^(https?:|blob:|data:image\/)/i.test(url)) return undefined;
  const name = target.alt.trim() || "image";
  return { image: { key: url, source: { kind: "url", url }, name } };
}

export function imageContextActions(event: MouseEvent, target: HTMLElement, t: TFunction): ContentAction[][] | undefined {
  const selected = targets.get(event) ?? domImage(target);
  if (!selected) return undefined;
  const { image, loaded, nativeReveal, open } = selected;
  const url = loaded?.url ?? (image.source.kind === "url" ? image.source.url : "");
  const origin = selected.origin ?? target;
  const field = attachmentField(origin);
  const read = () => imageBlob(url, loaded);
  return [
    [
      { label: t("common.contextMenu.openTab"), icon: PanelRight, run: open ?? (() => openImageInPanel(image)) },
      ...(nativeReveal ? [{ label: t("common.contextMenu.openExplorer"), icon: FolderOpen, run: nativeReveal }] : []),
    ],
    [
      { label: t("common.contextMenu.copy"), icon: Copy,
        disabled: typeof ClipboardItem === "undefined" || !navigator.clipboard?.write,
        run: () => navigator.clipboard.write([new ClipboardItem({ "image/png": read().then(png) })]) },
      ...(selected.loaded ? [{ label: t("common.contextMenu.addToChat"), icon: Paperclip, disabled: !field,
        run: async () => {
          const blob = await read();
          if (!field || field !== attachmentField(origin)) return;
          const data = new DataTransfer();
          data.items.add(new File([blob], image.name, { type: blob.type }));
          // Reuse the composer's attachment limits and staging; this never sends the draft.
          field.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
        } }] : []),
    ],
    [
      { label: t("common.contextMenu.download"), icon: Download, run: async () => {
        const blob = await read();
        const { saveStudioExport } = await import("../../platform/studio-export.js");
        await saveStudioExport(image.name, blob.type, new Uint8Array(await blob.arrayBuffer()));
      } },
    ],
  ];
}
