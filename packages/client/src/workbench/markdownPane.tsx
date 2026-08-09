/**
 * The rendered `.md` editor tab, and the toggle back to source.
 *
 * ## Why not VS Code's markdown preview
 *
 * `@codingame/monaco-vscode-markdown-language-features-default-extension` exists and would give
 * the real thing - but VS Code's preview is a **webview**, and a webview needs the extension host
 * that the workbench design leaves unresolved under Tauri's custom protocol. This pane renders on
 * the same `MarkdownContent` the chat transcript uses, which sidesteps the extension host and buys
 * a property worth having on its own: a fenced block looks identical in a transcript and in a file.
 *
 * ## Rendered is the default, and how you get back
 *
 * `registerEditor` at `default` priority claims `*.md`, so opening one from the Explorer opens the
 * rendered view. That is the right default here because of what markdown *is* in this app: plans,
 * specs, READMEs, AGENTS.md and agent-written notes - documents read far more often than edited.
 * A source default would also make the feature invisible: nobody discovers a preview they have to
 * ask for.
 *
 * Two routes back, deliberately:
 *
 * 1. The **Source** button in the pane's own header. Labelled, always visible, and the one this
 *    package's tests drive.
 * 2. A **Toggle Markdown Preview** action in the editor title bar, which is the only route that
 *    exists once the tab *is* the text editor and this pane is no longer on screen.
 *
 * Both go through `IEditorService.replaceEditors`, so the tab swaps in place rather than opening a
 * second tab with the same name. And if both were somehow broken, closing the tab and reopening
 * the file from the Explorer still lands on the preview - the user is never trapped in one view.
 *
 * The title action is a *toggle* rather than a pair of "show preview" / "show source" items with
 * complementary `when` clauses. One clause (`resourceExtname == .md`) has one way to be wrong;
 * two clauses keyed on the active editor's type have several, all of them silent.
 *
 * ## Content comes from the text model, not from disk
 *
 * `ITextModelService.createModelReference` resolves the same model the text editor edits, so
 * toggling source -> edit -> preview shows the edit rather than the last saved bytes, and a file
 * changed underneath the app repaints. Reading through `IFileService` instead would show stale
 * text in exactly the workflow the toggle exists for.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";

/** Stable across releases: it is persisted inside the editor-part layout. */
export const MARKDOWN_EDITOR_TYPE_ID = "cadre.markdownPreview";

/** `DEFAULT_EDITOR_ASSOCIATION.id` - the resolver's name for "the plain text editor". */
const TEXT_EDITOR_ID = "default";

export const MARKDOWN_TOGGLE_COMMAND = "cadre.markdown.toggleView";

/**
 * Basename-only, which is what `globMatchesResource` compares against for a pattern with no `/`.
 * Scheme-agnostic on purpose; `canSupportResource` below is what actually confines it.
 */
const MARKDOWN_GLOB = "*.md";

/** Schemes a preview may be opened for. `untitled` is excluded: a new buffer is for typing into. */
const PREVIEWABLE_SCHEMES = new Set(["cadre", "file", "vscode-remote"]);

/** Pure, and exported, so the routing rule is testable without a workbench. */
export function canPreviewMarkdown(resource: { scheme: string; path: string }): boolean {
  if (!PREVIEWABLE_SCHEMES.has(resource.scheme)) return false;
  return resource.path.toLowerCase().endsWith(".md");
}

export function markdownFileName(resource: { path: string }): string {
  const segments = resource.path.split("/");
  return segments[segments.length - 1] || resource.path;
}

// ---------------------------------------------------------------------------
// The React body
// ---------------------------------------------------------------------------

/**
 * The rendered document, with the view toggle above it.
 *
 * The header is inside the pane rather than only in the editor title bar because it has to carry a
 * *label*. An icon-only toolbar button is the correct VS Code idiom and is genuinely worse here:
 * "this file is being shown rendered, and there is a source view" is exactly the thing a reader
 * who has never seen this feature needs told, once.
 */
export function MarkdownDocument({
  name,
  text,
  onShowSource,
}: {
  name: string;
  text: string;
  onShowSource: () => void;
}) {
  return (
    <div className="flex h-full w-full flex-col bg-background text-foreground" data-markdown-pane="">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-3 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground">{name}</span>
        <div className="flex items-center gap-1" role="group" aria-label="Markdown view">
          <span
            aria-current="true"
            className="rounded border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
          >
            Rendered
          </span>
          <button
            type="button"
            onClick={onShowSource}
            data-markdown-show-source=""
            className="rounded border border-border bg-background px-2 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          >
            Source
          </button>
        </div>
      </div>
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <MarkdownContent variant="document" text={text} className="mx-auto max-w-[90ch] text-sm leading-relaxed" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

interface Disposable {
  dispose(): void;
}

interface PaneEntry {
  portal: PortalHandle;
  modelRef?: Disposable;
  contentListener?: Disposable;
}

const panes = new Map<object, PaneEntry>();

/** Test/inspection seam: how many markdown preview panes are mounted. */
export function mountedMarkdownPanes(): number {
  return panes.size;
}

let registration: Promise<Disposable> | undefined;

const INERT: Disposable = { dispose() {} };

/** What we need of a resolved text model, without naming VS Code's own interfaces. */
interface TextModelReference {
  object: { textEditorModel: { getValue(): string; onDidChangeContent(listener: () => void): Disposable } };
  dispose(): void;
}

/**
 * The three services this pane needs, none of them at registration time.
 *
 * A function rather than a hand-written interface so the services keep their real types: naming
 * them structurally would mean this file no longer typechecks against the API it calls. The
 * dynamic `import()` inside is what keeps that free - `typeof import(...)` in a type position
 * would drag VS Code's CSS into every jsdom test that reaches this module.
 */
async function resolveServices() {
  const { getService, IEditorService, IEditorGroupsService, ITextModelService } = await import(
    "@codingame/monaco-vscode-api"
  );
  const [editorService, groupsService, textModelService] = await Promise.all([
    getService(IEditorService),
    getService(IEditorGroupsService),
    getService(ITextModelService),
  ]);
  return {
    editorService,
    groupsService,
    textModelService: textModelService as unknown as {
      createModelReference(resource: URI): Promise<TextModelReference>;
    },
  };
}

type MarkdownServices = Awaited<ReturnType<typeof resolveServices>>;

/**
 * Register the markdown preview editor, its input, its serializer and the title-bar toggle.
 *
 * Must run after `initialize()` and **before anything opens a file**, which is why `panes.tsx`
 * calls it: `services.ts` awaits `initSessionPanes()` as its last step, so piggybacking there is
 * the one hook guaranteed to be in place before `openFileEditor` can resolve a `.md`.
 *
 * Resolves to an inert handle with no workbench, so a jsdom unit test that imports this module
 * never reaches the VS Code service graph.
 *
 * ## Why the registrations come before the services
 *
 * "Before anything opens a file" is not the only deadline. The editor part restores its persisted
 * layout on its own schedule, and a serializer that is not registered when it does **drops that
 * tab** - silently, with no error, and looking exactly like a tab the user closed. So everything
 * needed to restore a tab (the pane, the resolver, the serializer) is registered off the *first*
 * await, one dynamic import deep, and the three services are resolved on a promise nothing here
 * blocks on.
 *
 * That ordering is the same one `panes.tsx` spells out for the session serializer and for the same
 * reason - it starts this function and only awaits it at the bottom, so any await added above these
 * registrations would push them behind the restore it is trying to beat. The services are used by
 * `setInput`, by `swap` and by the toggle command, all of which run in response to something a user
 * or the workbench did, i.e. long after this resolves. `findInput` is the one caller that cannot
 * wait, and it degrades to "no live input found", which costs a duplicate construction that
 * `matches()` then de-duplicates.
 */
export function registerMarkdownEditor(): Promise<Disposable> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async () => {
    const {
      EditorPane,
      SimpleEditorInput,
      RegisteredEditorPriority,
      registerEditor,
      registerEditorPane,
      registerEditorSerializer,
    } = await import("@codingame/monaco-vscode-views-service-override");

    /** Resolved once, off to the side; see the header. `undefined` until it lands. */
    let resolved: MarkdownServices | undefined;
    const services = resolveServices().then((ready) => (resolved = ready));
    // Nothing awaits `services` until a user does something, so a rejection would otherwise be
    // an unhandled one - reported with no stack that names this file. Attaching a handler here
    // marks it handled; every real `await services` below still rejects and still reports.
    services.catch(() => {});

    /**
     * Identity is `(typeId, resource)`. The text editor's own input for the same file has a
     * different `typeId`, so the two are different editors to the editor part - which is what lets
     * `replaceEditors` swap one for the other in place.
     */
    class MarkdownPreviewInput extends SimpleEditorInput {
      static readonly ID = MARKDOWN_EDITOR_TYPE_ID;

      constructor(resource: URI) {
        super(resource);
        this.setName(markdownFileName(resource));
      }

      get typeId(): string {
        return MarkdownPreviewInput.ID;
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return other instanceof MarkdownPreviewInput && other.resource?.toString() === this.resource?.toString();
      }

      /**
       * `override` is spelled out so reopen-closed-editor and history navigation come back to the
       * preview. Without it the untyped form re-resolves through the glob, which happens to give
       * the same answer today and would stop doing so the moment a user editor association is set.
       */
      override toUntyped() {
        return { resource: this.resource!, options: { override: MARKDOWN_EDITOR_TYPE_ID } };
      }
    }

    /** Swap one editor for the other view of the same file, in place, in its own group. */
    async function swap(editor: unknown, resource: URI, toPreview: boolean, group: unknown): Promise<void> {
      const { editorService } = await services;
      await editorService.replaceEditors(
        [
          {
            editor: editor as Parameters<typeof editorService.replaceEditors>[0][0]["editor"],
            replacement: {
              resource,
              options: { override: toPreview ? MARKDOWN_EDITOR_TYPE_ID : TEXT_EDITOR_ID, pinned: true },
            },
          },
        ],
        group as Parameters<typeof editorService.replaceEditors>[1],
      );
    }

    class MarkdownPreviewPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(MARKDOWN_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-markdown-pane", "");
        parent.appendChild(host);
        this.host = host;
      }

      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        const typed = input as MarkdownPreviewInput;
        const resource = typed.resource;
        const host = this.host;
        if (!host || !resource) return;
        host.setAttribute("data-markdown-resource", resource.toString());

        // Retargeting a reused pane: drop the previous file's model reference first, or the
        // listener below would keep repainting this pane from a document it no longer shows.
        this.releaseModel();

        const { textModelService } = await services;
        // Checked before the model load as well as after it. The service wait is a second place
        // this method can be overtaken - a pane disposed or retargeted during it would otherwise
        // go on to load a file for an input nobody is showing.
        if (token.isCancellationRequested || this.host !== host) return;
        const reference = await textModelService.createModelReference(resource);
        // The pane can be disposed or retargeted while that resolves. Releasing the reference we
        // just took is the whole cleanup: a leaked model reference keeps a file loaded forever.
        if (token.isCancellationRequested || this.host !== host) {
          reference.dispose();
          return;
        }
        const model = reference.object.textEditorModel;
        const render = () => (
          <MarkdownDocument
            name={markdownFileName(resource)}
            text={model.getValue()}
            onShowSource={() => void swap(typed, resource, false, this.group)}
          />
        );
        const existing = panes.get(this);
        if (existing) existing.portal.update(render());
        else panes.set(this, { portal: addPortal(host, render()) });
        const entry = panes.get(this)!;
        entry.modelRef = reference;
        entry.contentListener = model.onDidChangeContent(() => entry.portal.update(render()));
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-markdown-resource");
        super.clearInput();
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override focus(): void {
        super.focus();
        this.host?.querySelector<HTMLElement>("[data-markdown-show-source]")?.focus();
      }

      override dispose(): void {
        // Synchronous, and before super.dispose() detaches the container.
        this.unmount();
        super.dispose();
      }

      private releaseModel(): void {
        const entry = panes.get(this);
        if (!entry) return;
        entry.contentListener?.dispose();
        entry.modelRef?.dispose();
        entry.contentListener = undefined;
        entry.modelRef = undefined;
      }

      private unmount(): void {
        const entry = panes.get(this);
        if (!entry) return;
        this.releaseModel();
        entry.portal.dispose();
        panes.delete(this);
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(MARKDOWN_EDITOR_TYPE_ID, "Markdown Preview", MarkdownPreviewPane, [MarkdownPreviewInput]),
      registerEditor(
        MARKDOWN_GLOB,
        {
          id: MARKDOWN_EDITOR_TYPE_ID,
          label: "Markdown Preview",
          /**
           * `default` beats the built-in text editor: the resolver drops the editor whose id is
           * `default` from the candidate list and takes the highest-ranked survivor, so anything
           * at `builtin` or above wins. `option` ranks *below* that floor and is never chosen.
           *
           * Diff and merge stay at `option` so a `.md` in a diff view is still two text panes.
           * Belt and braces - we supply no `createDiffEditorInput`, and the resolver filters
           * registrations without one out of those paths - but the failure it prevents (an
           * unreadable diff) is worth two lines.
           */
          priority: {
            editor: RegisteredEditorPriority.default,
            diff: RegisteredEditorPriority.option,
            merge: RegisteredEditorPriority.option,
          },
        },
        { canSupportResource: (resource: URI) => canPreviewMarkdown(resource) },
        {
          createEditorInput: ({ resource }: { resource: URI }) => ({
            // Reuse the live input when this file is already previewed somewhere: `matches()`
            // would de-duplicate a second instance anyway, but reusing keeps the editor part
            // from constructing and immediately discarding one on every reveal.
            editor: findInput(resource) ?? new MarkdownPreviewInput(resource),
          }),
        } as unknown as Parameters<typeof registerEditor>[3],
      ),
      registerEditorSerializer(
        MARKDOWN_EDITOR_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          serialize(editor: unknown): string | undefined {
            const resource = (editor as MarkdownPreviewInput).resource;
            return resource ? JSON.stringify({ v: 1, uri: resource.toString() }) : undefined;
          }
          /**
           * Anything this build cannot read exactly is declined (`undefined`), which drops that one
           * tab and restores the rest - the same rollback contract `sessionEditorInput.ts` spells
           * out at length.
           */
          deserialize(_instantiationService: unknown, raw: string) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              return undefined;
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
            const payload = parsed as { v?: unknown; uri?: unknown };
            if (payload.v !== 1 || typeof payload.uri !== "string") return undefined;
            return new MarkdownPreviewInput(URI.parse(payload.uri));
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    let disposed = false;

    /**
     * The title-bar toggle, registered on the slow path.
     *
     * It needs three more modules and the editor service, and none of that has a deadline: an
     * action that appears a few milliseconds into the boot is invisible to a user, whereas the
     * registrations above have to beat the editor part's layout restore. Nothing else in this
     * file may move down here - a restored tab depends on all three of them.
     */
    void (async () => {
      const [{ MenuRegistry, MenuId }, { CommandsRegistry }, { ContextKeyExpr }, { editorService, groupsService }] =
        await Promise.all([
          import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
          import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
          import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
          services,
        ]);
      // Before anything is registered, not after. `dispose()` may have run while those imports
      // were in flight, and registering into a torn-down workbench only to unregister a tick
      // later fires registry events and can collide with the next registration's command id.
      if (disposed) return;
      const late = [
        CommandsRegistry.registerCommand(MARKDOWN_TOGGLE_COMMAND, () => {
          const active = editorService.activeEditor as { typeId?: string; resource?: URI } | undefined;
          const resource = active?.resource;
          if (!active || !resource || !canPreviewMarkdown(resource)) return;
          // `activeGroup`, because the command can also arrive from the palette, where there is no
          // group in the arguments and the active one is the only defensible answer.
          void swap(active, resource, active.typeId !== MARKDOWN_EDITOR_TYPE_ID, groupsService.activeGroup);
        }),
        MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
          group: "navigation",
          order: 100,
          command: {
            id: MARKDOWN_TOGGLE_COMMAND,
            title: "Toggle Markdown Preview",
            icon: { id: "preview" },
          },
          // `resourceExtname` is filled in per active editor by the workbench; it is the one key
          // that is true for *both* views of the file, which is what a single toggle needs.
          when: ContextKeyExpr.equals("resourceExtname", ".md"),
        }),
      ];
      // And again, because registering is not instantaneous either.
      if (disposed) for (const item of late) item.dispose();
      else registrations.push(...late);
    })().catch((err: unknown) => {
      // The toggle is an affordance; losing it must not surface as an unhandled rejection with no
      // context. The pane, the resolver and the serializer are already registered by here, so the
      // feature still works - the title-bar button is what is missing.
      console.error("[cadre] could not register the markdown preview toggle", err);
    });

    /**
     * The live input for this file, when there is one.
     *
     * Returns `undefined` before the services land, which is a real state now that registration no
     * longer waits for them: the caller then constructs an input the editor part de-duplicates
     * through `matches()`, so the answer is a wasted allocation rather than a second tab.
     */
    function findInput(resource: URI): MarkdownPreviewInput | undefined {
      const wanted = resource.toString();
      for (const group of resolved?.groupsService.groups ?? []) {
        for (const editor of group.editors) {
          if (editor instanceof MarkdownPreviewInput && editor.resource?.toString() === wanted) return editor;
        }
      }
      return undefined;
    }

    return {
      dispose() {
        disposed = true;
        for (const item of registrations) item.dispose();
        registration = undefined;
      },
    };
  })();
  return registration;
}
