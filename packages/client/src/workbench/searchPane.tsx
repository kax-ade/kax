/**
 * Global search, as an editor in the reference column.
 *
 * # Why it lives here
 *
 * The right-hand column of buddy mode is the reference surface: I2 says it exists *iff* a
 * non-session editor is open, and `planBuddyLayout` files anything without a `sessionId` under
 * `reference` and makes the column for it. So search needs no layout exception at all - it is a
 * non-session editor, which is the whole of the contract.
 *
 * It also inherits one behaviour for free, and that is worth stating because it looks like a
 * feature that had to be built: `planBuddyLayout` closes the preview placeholder the moment a
 * *real* reference editor is open (`files.length > 0` retires `stale`). Opening search therefore
 * replaces "Choose a file..." rather than stacking a second tab beside it - provided `describe()`
 * does **not** flag this input as a placeholder, which is exactly why `buddyLayout.workbench.ts`
 * needs its own branch for this type id.
 *
 * # Shape
 *
 * `previewPane.tsx`, structurally: a `SimpleEditorInput` whose `matches()` is a type check (one
 * instance, ever), an `EditorPane` that mounts the React body through `addPortal` so the existing
 * providers apply, an explicit-px `layout`, a portal disposed before `super.dispose()`, and a
 * serializer so a column the user opened survives a reload. No `registerEditor`: this input is
 * never resolved from a resource glob, only ever opened directly.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { SearchPanel } from "../components/GlobalSearch/SearchPanel.js";
import { requestSearch, type SearchIntent } from "../search/intent.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { SEARCH_PANE_RESOURCE, SEARCH_PANE_TYPE_ID } from "./searchColumn.js";

interface Disposable {
  dispose(): void;
}

export interface SearchPaneApi extends Disposable {
  /**
   * Open the pane, optionally aiming it at a query.
   *
   * The intent is published *before* the editor opens rather than passed into the input: the panel
   * may be mounting for the first time or may already be on screen, and `search/intent.ts` is what
   * covers both orders.
   */
  open(intent?: SearchIntent): Promise<void>;
}

const INERT: SearchPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<SearchPaneApi> | undefined;

/**
 * Open global search from anywhere - the keybinding, the empty previewer, a scoped action.
 *
 * The one entry point callers outside the workbench should use: it registers on demand, so nothing
 * has to know whether `initSessionPanes` has run yet, and it is a no-op without a workbench rather
 * than a throw, so a browser-mode or jsdom caller does not need a guard of its own.
 */
export async function openGlobalSearch(intent?: SearchIntent): Promise<void> {
  await (await registerSearchPane()).open(intent);
}

export function registerSearchPane(): Promise<SearchPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<SearchPaneApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane, registerEditorSerializer } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );

    class GlobalSearchInput extends SimpleEditorInput {
      static readonly ID = SEARCH_PANE_TYPE_ID;

      constructor() {
        super(URI.parse(SEARCH_PANE_RESOURCE));
        this.setName("Search");
      }

      get typeId(): string {
        return GlobalSearchInput.ID;
      }

      /**
       * A type check, not a resource comparison: there is one search pane, and two open at once
       * would be two independent queries competing for the same column.
       */
      override matches(other: unknown): boolean {
        return other === this || other instanceof GlobalSearchInput;
      }
    }

    const portals = new WeakMap<object, PortalHandle>();

    class GlobalSearchPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(SEARCH_PANE_TYPE_ID, group);
      }

      /** Mounted here, not in `setInput`: the body reads nothing off the input. */
      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-search-pane", "");
        parent.appendChild(host);
        this.host = host;
        portals.set(this, addPortal(host, <SearchPanel />));
      }

      /**
       * Put the caret in the query box when the workbench focuses this editor.
       *
       * The base implementation focuses the *container*, which is the correct default for an editor
       * whose body owns its own focus management and the wrong one for a panel with a single input:
       * search is opened by a chord as often as by a click, and a chord that leaves the user one
       * click short of typing is a chord nobody uses twice.
       *
       * `SearchBar` also focuses itself on mount, and the two are not redundant - they cover
       * opposite orders. The React body mounts through a portal, so on a cold open the input does
       * not exist yet when this runs (hence the fallback), and on a reopen of an already-mounted
       * panel the mount effect will never run again. Whichever of the two is second is the one that
       * wins, which is what makes the caret land either way.
       */
      override focus(): void {
        const box = this.host?.querySelector<HTMLInputElement>("[data-cadre-search-input]");
        if (!box) {
          super.focus();
          return;
        }
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        // A definite box: the parent is sized by the grid, and the results list scrolls inside it.
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        // Synchronous and before `super.dispose()` detaches the container, or React is left holding
        // a subtree mounted into a detached node - see `portals.tsx`.
        portals.get(this)?.dispose();
        portals.delete(this);
        super.dispose();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(SEARCH_PANE_TYPE_ID, "Search", GlobalSearchPane, [GlobalSearchInput]),
      registerEditorSerializer(
        SEARCH_PANE_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          /**
           * No payload, deliberately.
           *
           * The query is not persisted here: a restored window that re-ran yesterday's search
           * across every machine would spend real disk on a question nobody asked again. Recent
           * searches are remembered in the store instead, where the user can pick one.
           */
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
            return new GlobalSearchInput();
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    return {
      async open(intent) {
        if (intent) requestSearch(intent);
        const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
        const editorService = await getService(IEditorService);
        // No group named: `directBuddyOpens` routes a reference into the right column, making it if
        // it does not exist.
        await editorService.openEditor(new GlobalSearchInput() as never, { pinned: true } as never);
      },
      dispose() {
        for (const entry of registrations) entry.dispose();
        // The memo goes with them, or a workbench torn down and started again in one page gets this
        // object back with its registrations already disposed: no pane and no serializer, so the tab
        // is dropped on the next restore.
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // A rejection must not be cached either: `??=` would hand the same failure to every later
    // caller for the life of the page. Dropped, then rethrown so *this* caller still hears it.
    registration = undefined;
    throw err;
  });
  return registration;
}
