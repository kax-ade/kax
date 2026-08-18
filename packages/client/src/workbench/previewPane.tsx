/**
 * The file previewer's empty state, as an editor.
 *
 * # Why an input and not an empty group
 *
 * Buddy mode's I2 says the right group exists *iff* a non-session editor is open, and the
 * enforcement loop removes a group that is surplus - which is exactly what an empty second column
 * is, and exactly the flash `splitGuard.ts` was written to stop. So the previewer opens by opening
 * *something*: a placeholder editor, which the planner files under `reference` like any file and
 * for which it creates the right group without needing an exception. It is also the only way to
 * render "Choose a file..." at all - VS Code's empty-group watermark is not ours to replace.
 *
 * The placeholder is transient: `planBuddyLayout` closes it the moment a real file arrives, and
 * `describe()` gives it no `resource`, so I4's per-session memory never records it and nothing ever
 * tries to reopen `cadre-preview:/empty` as a file.
 *
 * # Shape
 *
 * The same four moves as `markdownPane.tsx`, minus the resolver: a `SimpleEditorInput` subclass, an
 * `EditorPane` subclass, `addPortal` for the React body, and a serializer so a column the user
 * opened is still there after a reload. There is deliberately **no** `registerEditor` call - this
 * input is never resolved from a resource glob, it is only ever opened directly.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { PreviewEmpty } from "../components/PreviewEmpty.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { PREVIEW_PLACEHOLDER_RESOURCE, PREVIEW_PLACEHOLDER_TYPE_ID } from "./previewColumn.js";

interface Disposable {
  dispose(): void;
}

/** What the split command needs of this module. Inert without a workbench. */
export interface PreviewPaneApi extends Disposable {
  /** Open the placeholder, or focus it if it is already open. */
  open(): Promise<void>;
}

const INERT: PreviewPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<PreviewPaneApi> | undefined;

/**
 * Register the placeholder pane and its serializer.
 *
 * Called from `initSessionPanes()` for the reason stated there: the editor part restores its
 * persisted layout on its own schedule, and a serializer that is not registered by then drops that
 * tab silently. Memoised, so the split command can call it again without registering twice.
 */
export function registerPreviewPane(): Promise<PreviewPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<PreviewPaneApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane, registerEditorSerializer } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );

    /**
     * One editor, identified by a resource that is **identity, not storage** - the same rule
     * `SESSION_SCHEME` states in `panes.tsx`. `cadre-preview:` has no file system provider, so a
     * stray attempt to read it fails loudly rather than quietly opening some file.
     *
     * `matches()` is therefore a type check and not a resource comparison: there is only ever one
     * of these, and two open at once would be two tabs saying "no file open" beside each other.
     */
    class PreviewPlaceholderInput extends SimpleEditorInput {
      static readonly ID = PREVIEW_PLACEHOLDER_TYPE_ID;

      constructor() {
        super(URI.parse(PREVIEW_PLACEHOLDER_RESOURCE));
        this.setName("Preview");
      }

      get typeId(): string {
        return PreviewPlaceholderInput.ID;
      }

      override matches(other: unknown): boolean {
        return other === this || other instanceof PreviewPlaceholderInput;
      }
    }

    const portals = new WeakMap<object, PortalHandle>();

    class PreviewPlaceholderPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(PREVIEW_PLACEHOLDER_TYPE_ID, group);
      }

      /**
       * Mounted here rather than in `setInput`, unlike the other two panes: the body depends on
       * nothing the input carries, so there is nothing a retarget could change.
       */
      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-preview-pane", "");
        parent.appendChild(host);
        this.host = host;
        portals.set(this, addPortal(host, <PreviewEmpty />));
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        // A definite box, for the same reason the session pane needs one: the parent is sized by
        // the grid rather than by content, and the body centres itself in whatever it is given.
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        // Synchronous and before `super.dispose()` removes the container, or React would be left
        // holding a subtree mounted into a detached node - see `portals.tsx`.
        portals.get(this)?.dispose();
        portals.delete(this);
        super.dispose();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(PREVIEW_PLACEHOLDER_TYPE_ID, "Preview", PreviewPlaceholderPane, [PreviewPlaceholderInput]),
      registerEditorSerializer(
        PREVIEW_PLACEHOLDER_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          /** No payload: the placeholder *is* its own state. The version guards a future one. */
          serialize(): string {
            return JSON.stringify({ v: 1 });
          }
          deserialize(_instantiationService: unknown, raw: string) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              return undefined;
            }
            // Anything this build cannot read exactly is declined, which drops this one tab and
            // restores the rest - the rollback contract `sessionEditorInput.ts` spells out.
            if (typeof parsed !== "object" || parsed === null) return undefined;
            if ((parsed as { v?: unknown }).v !== 1) return undefined;
            return new PreviewPlaceholderInput();
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    return {
      async open() {
        const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
        const editorService = await getService(IEditorService);
        // No group is named: `directBuddyOpens` routes a reference into the right column, making it
        // if it does not exist - which is the whole reason the empty state is an editor.
        await editorService.openEditor(new PreviewPlaceholderInput() as never, { pinned: true } as never);
      },
      dispose() {
        for (const entry of registrations) entry.dispose();
        // The memo goes with them, or a workbench that is torn down and started again in one page
        // gets this same object back with its registrations already disposed: no pane for the
        // placeholder and no serializer, so the tab is dropped on the next restore.
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // A rejection must not be cached either: `??=` would hand the same failure to every later
    // caller for the life of the page, so a start that failed here could never be retried.
    // Dropped, then rethrown so *this* caller still hears it - `markdownPane.tsx` at greater length.
    registration = undefined;
    throw err;
  });
  return registration;
}
