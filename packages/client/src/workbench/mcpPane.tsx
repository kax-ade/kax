/**
 * The MCP column: the active session's MCP servers and where each one stands, as an editor in
 * buddy mode's right group.
 *
 * # Shape
 *
 * `previewPane.tsx`'s four moves — a `SimpleEditorInput` subclass, an `EditorPane` subclass,
 * `addPortal` for the React body, and a serializer so a column the user opened is still there after
 * a reload — plus a command and a palette entry so it can be opened from somewhere other than the
 * strip above the composer. No `registerEditor`: this input is never resolved from a resource glob.
 *
 * # Why the pane takes no session
 *
 * The body reads `activeSessionId` from the store itself and follows it. That is what makes the
 * column *one* tab rather than one per session, spares it a `setInput` retarget and a serializer
 * payload, and is why `describe()` in `buddyLayout.workbench.ts` gives it no `resource`: I4
 * remembers references *of a session*, and this is a view of whichever session is in front.
 *
 * # One write, and the rest still absent on purpose
 *
 * The first cut showed what the vendors report and nothing else, on the rule that a button which
 * cannot work is worse than none. The refresh on each row is what passed that test: codex answers
 * `mcpServerStatus/list` on demand, and where a vendor cannot be asked again the same control
 * offers the thing that does work — restarting the agent, which re-reads the config and launches
 * the servers afresh. See `McpPanel` for how the two are chosen apart.
 *
 * Add, remove and sign-in are still missing, and still for the original reason: each is a write to
 * a vendor's config file or a request no vendor exposes to CADRE.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { McpPanel } from "../components/McpPanel.js";
import { isWorkbenchStarted } from "./host.js";
import { MCP_PANE_RESOURCE, MCP_PANE_TYPE_ID, OPEN_MCP_PANE_COMMAND } from "./mcpColumn.js";
import { addPortal, type PortalHandle } from "./portals.js";

interface Disposable {
  dispose(): void;
}

/** What the strip and the palette need of this module. Inert without a workbench. */
export interface McpPaneApi extends Disposable {
  /** Open the column, or focus it if it is already open. */
  open(): Promise<void>;
}

const INERT: McpPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<McpPaneApi> | undefined;

/**
 * Register the pane, its serializer, and its command.
 *
 * Called from `initSessionPanes()` beside the previewer, for the reason stated there: a serializer
 * not registered before the editor part restores its layout drops the persisted tab silently.
 * Memoised, so the strip can call it again without registering twice.
 */
export function registerMcpPane(): Promise<McpPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<McpPaneApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane, registerEditorSerializer } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );

    /**
     * One editor, identified by a resource that is identity, not storage. `matches()` is a type
     * check: there is only ever one of these, and two would be two copies of the same list.
     */
    class McpPaneInput extends SimpleEditorInput {
      static readonly ID = MCP_PANE_TYPE_ID;

      constructor() {
        super(URI.parse(MCP_PANE_RESOURCE));
        this.setName("MCP");
      }

      get typeId(): string {
        return McpPaneInput.ID;
      }

      override matches(other: unknown): boolean {
        return other === this || other instanceof McpPaneInput;
      }
    }

    const portals = new WeakMap<object, PortalHandle>();

    class McpEditorPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(MCP_PANE_TYPE_ID, group);
      }

      /** Mounted here rather than in `setInput`: the body depends on nothing the input carries. */
      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-mcp-pane", "");
        parent.appendChild(host);
        this.host = host;
        portals.set(this, addPortal(host, <McpPanel />));
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        // Synchronous and before `super.dispose()` removes the container — see `portals.tsx`.
        portals.get(this)?.dispose();
        portals.delete(this);
        super.dispose();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(MCP_PANE_TYPE_ID, "MCP", McpEditorPane, [McpPaneInput]),
      registerEditorSerializer(
        MCP_PANE_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          /** No payload: the pane follows the active session. The version guards a future one. */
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
            // restores the rest — the rollback contract `sessionEditorInput.ts` spells out.
            if (typeof parsed !== "object" || parsed === null) return undefined;
            if ((parsed as { v?: unknown }).v !== 1) return undefined;
            return new McpPaneInput();
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    async function open(): Promise<void> {
      const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
      const editorService = await getService(IEditorService);
      // No group is named: `directBuddyOpens` routes a reference into the right column, making it
      // if it does not exist.
      await editorService.openEditor(new McpPaneInput() as never, { pinned: true } as never);
    }

    /**
     * The command and its palette entry have no restore deadline, so they land off the first
     * await — the same split `markdownPane.tsx` makes. A command registered with
     * `CommandsRegistry` alone is invisible in the palette; it has to be contributed to
     * `MenuId.CommandPalette` too, and with no `when` (see the markdown pane for why).
     */
    let disposed = false;
    void (async () => {
      const [{ MenuRegistry, MenuId }, { CommandsRegistry }] = await Promise.all([
        import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
      ]);
      const late = [
        CommandsRegistry.registerCommand(OPEN_MCP_PANE_COMMAND, () => void open()),
        MenuRegistry.appendMenuItem(MenuId.CommandPalette, {
          command: { id: OPEN_MCP_PANE_COMMAND, title: "MCP: Show Servers" },
        }),
      ];
      // A workbench torn down while these were loading has already emptied `registrations`;
      // pushing there now would leave two entries nobody can reach.
      if (disposed) for (const entry of late) entry.dispose();
      else registrations.push(...late);
    })().catch((error: unknown) => {
      console.warn("[cadre] the MCP pane's command did not register", error);
    });

    return {
      open,
      dispose() {
        disposed = true;
        for (const entry of registrations.splice(0)) entry.dispose();
        // The memo goes with them, or a workbench torn down and started again in one page gets
        // this object back with its registrations already disposed.
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // A rejection must not be cached either — `previewPane.tsx` at greater length.
    registration = undefined;
    throw err;
  });
  return registration;
}
