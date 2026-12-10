/**
 * An image from the chat, as a workbench tab.
 *
 * # Shape
 *
 * `mcpPane.tsx`'s moves — a `SimpleEditorInput` subclass, an `EditorPane` subclass and `addPortal`
 * for the React body — minus the serializer. An inline image (a tool result's base64) has no file
 * to reopen after a reload, and a file image is one click away in the chat that showed it, so a tab
 * restored from a layout would mostly be a tab that could no longer say what it was. Declining to
 * serialize drops the tab on reload; it never restores a broken one. With no serializer there is no
 * restore deadline either, so this registers lazily on first use rather than from `initSessionPanes`.
 *
 * # Why not the file editor
 *
 * VS Code's text editor refuses a PNG as binary (`e2e/workbench.spec.ts` asserts exactly that), and
 * an inline image has no resource at all. The body reads bytes through the same `useImage` the chat
 * tiles use, so the daemon's authorizer decides here exactly as it does there.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button.js";
import { FilePathTooltip } from "../components/ui/tooltip.js";
import { sourceKey, useImage, type GalleryImage } from "../components/chatImages/source.js";
import { useImageContextMenu } from "../components/chatImages/imageContextActions.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { isWorkbenchStarted } from "./host.js";
import { mountImageEvidence } from "./imageEvidence.js";
import { IMAGE_PANE_SCHEME, IMAGE_PANE_TYPE_ID } from "./imageColumn.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { fileTabDescription, fileTabTitle } from "./tabDescription.js";

interface Disposable {
  dispose(): void;
}

export interface ImagePaneApi extends Disposable {
  /** Open the image in a tab, or focus the tab already showing it. */
  open(image: GalleryImage): Promise<void>;
}

const INERT: ImagePaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<ImagePaneApi> | undefined;

/**
 * An image's identity: the full cache key, so two different inline images can never be one tab.
 * Hashed only for the resource path, which is shown nowhere and read by nothing; equality is on the
 * key itself (see `matches`), so a hash collision cannot merge two tabs either.
 */
function identityHash(key: string): string {
  // FNV-1a over the whole key.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** The pane's body: the image, fitted, with a click to see it at actual size. */
function ImagePaneBody({ image }: { image: GalleryImage }) {
  const t = useT();
  const state = useImage(image.source);
  const [actual, setActual] = useState(false);
  const label = image.alt || image.name;
  const readyImage = state.status === "ready" ? state.image : undefined;
  const contextMenu = useImageContextMenu(image, readyImage);
  const evidenceHost = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!readyImage || !evidenceHost.current) return;
    return mountImageEvidence(evidenceHost.current, image, readyImage);
  }, [image, readyImage]);
  return (
    <div
      data-image-pane=""
      className={cn(
        "flex h-full w-full flex-col bg-background text-foreground",
      )}
    >
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-divider px-3 text-xs text-muted-foreground">
        <FilePathTooltip label={image.source.kind === "file" ? image.source.path : image.name} anchorClassName="min-w-0 flex-1">
          <span className="min-w-0 flex-1 truncate font-mono">
            {image.source.kind === "file" ? image.source.path : image.name}
          </span>
        </FilePathTooltip>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-pressed={actual}
          disabled={state.status !== "ready"}
          onClick={() => setActual((value) => !value)}
          data-image-pane-zoom=""
        >
          {actual ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
          {actual ? t("session.images.fitToWindow") : t("session.images.actualSize")}
        </Button>
      </div>
      <div ref={evidenceHost} className="max-h-[70%] shrink-0 overflow-auto" />
      <div className={cn("min-h-0 flex-1 p-4", actual ? "overflow-auto" : "flex items-center justify-center overflow-hidden")}>
        {state.status === "ready" ? (
          <img
            src={state.image.url}
            alt={label}
            data-image-pane-img=""
            onContextMenu={(event) => contextMenu(event)}
            style={{ imageOrientation: "none" }}
            onError={() => state.markBroken()}
            onClick={() => setActual((value) => !value)}
            className={actual ? "m-auto block max-w-none cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in object-contain"}
          />
        ) : state.status === "loading" ? (
          <span role="status" className="text-xs text-muted-foreground">
            {t("session.images.loading")}
          </span>
        ) : (
          <span role="alert" className="text-xs text-destructive">
            {state.reason === "denied"
              ? t("session.images.denied", { machine: image.machineName ?? "" })
              : state.reason === "missing"
                ? t("session.images.missing", { machine: image.machineName ?? "" })
                : t("session.images.failed")}
          </span>
        )}
      </div>
    </div>
  );
}

/** Register the pane type. Memoised; inert without a workbench, like every pane here. */
export function registerImagePane(): Promise<ImagePaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<ImagePaneApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );

    class ImagePaneInput extends SimpleEditorInput {
      static readonly ID = IMAGE_PANE_TYPE_ID;
      readonly image: GalleryImage;
      readonly imageId: string;

      constructor(image: GalleryImage) {
        // The pin too: a rewritten file is a different picture, and each version gets its own tab.
        const key = `${sourceKey(image.source)}\u0000${image.source.kind === "file" ? (image.source.pin ?? "") : ""}`;
        super(URI.from({ scheme: IMAGE_PANE_SCHEME, path: `/${identityHash(key)}` }));
        this.image = image;
        this.imageId = key;
        this.setName(image.name);
      }

      get typeId(): string {
        return ImagePaneInput.ID;
      }

      /**
       * A file image's folder, so two same-named pictures read apart (`tabDescription.ts`). An
       * inline or fetched image has no folder to name.
       */
      override getDescription(verbosity?: number): string {
        return this.image.source.kind === "file" ? fileTabDescription(this.image.source.path, verbosity) : "";
      }

      /** The whole path on hover, as a file tab's. */
      override getTitle(verbosity?: number): string {
        return this.image.source.kind === "file" ? fileTabTitle(this.getName(), this.image.source.path, verbosity) : this.getName();
      }

      override matches(other: unknown): boolean {
        return other === this || (other instanceof ImagePaneInput && other.imageId === this.imageId);
      }
    }

    const portals = new WeakMap<object, PortalHandle>();

    class ImageEditorPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(IMAGE_PANE_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-image-pane", "");
        parent.appendChild(host);
        this.host = host;
      }

      /** One pane instance is reused across inputs, so the body follows the input it is given. */
      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        // A later `setInput` or a `clearInput` may have landed while this one awaited.
        if (!this.host || !(input instanceof ImagePaneInput) || this.input !== input) return;
        this.unmount();
        portals.set(this, addPortal(this.host, <ImagePaneBody key={input.imageId} image={input.image} />));
      }

      /**
       * The workbench keeps a pane and clears its input when the tab closes or is hidden, so the
       * body is unmounted here and not only in `dispose()` — otherwise a closed tab would keep its
       * React tree, and through it the image's blob, alive for the life of the group.
       */
      override clearInput(): void {
        this.unmount();
        super.clearInput();
      }

      private unmount(): void {
        portals.get(this)?.dispose();
        portals.delete(this);
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        this.unmount();
        super.dispose();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(IMAGE_PANE_TYPE_ID, "Image", ImageEditorPane, [ImagePaneInput]),
    ];

    async function open(image: GalleryImage): Promise<void> {
      const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
      const editorService = await getService(IEditorService);
      // No group named: buddy mode's `directBuddyOpens` routes a reference into the right column,
      // making one if there is none — the same path the MCP column takes.
      await editorService.openEditor(new ImagePaneInput(image) as never, { pinned: true } as never);
    }

    return {
      open,
      dispose() {
        for (const entry of registrations.splice(0)) entry.dispose();
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    registration = undefined;
    throw err;
  });
  return registration;
}
