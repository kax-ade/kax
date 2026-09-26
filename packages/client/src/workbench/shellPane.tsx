/**
 * A background shell's output as an editor of its own kind.
 *
 * `subagentPane.tsx`'s shape, one scheme over, and for its reasons: a shell opens **beside** the chat
 * that started it, so in buddy mode it must be a *reference* (right group, remembered per parent,
 * never closed by the planner) rather than a session editor, and focusing its tab must not move
 * `activeSessionId`. Buddy mode decides role by scheme (`sessionIdOf` in `buddyLayout.workbench.ts`),
 * so `cadre-shell:` is a reference to every rule there without `buddyLayout.ts` learning a third
 * role. See `docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.6.
 *
 * The body is `ShellPanel`, which reads the row off the parent's transcript and polls the daemon for
 * the file while the row is running. A closed tab simply stops asking; nothing is subscribed.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { ShellPanel } from "../components/ShellPanel.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { editorTitle } from "../lib/tooltip.js";

interface Disposable {
  dispose(): void;
}

export interface ShellRef {
  sessionId: string;
  taskId: string;
}

/** `cadre-shell:/<sessionId>/<taskId>` - identity, never storage, exactly as `SESSION_SCHEME` is. */
export const SHELL_SCHEME = "cadre-shell";
export const SHELL_EDITOR_TYPE_ID = "cadre.shellEditor";
/** Scheme-confined for `SESSION_RESOURCE_GLOB`'s reason: a bare `*` would claim every resource. */
const SHELL_RESOURCE_GLOB = `${SHELL_SCHEME}:/**`;

/** Both ids in the path, not the authority, which `URI.toString()` would lower-case. */
export function shellResource(ref: ShellRef): URI {
  return URI.from({ scheme: SHELL_SCHEME, path: `/${ref.sessionId}/${ref.taskId}` });
}

/**
 * The shell a `cadre-shell:` resource names, or undefined for anything else.
 *
 * Only the canonical form is accepted, so two spellings of one shell cannot become two tabs. The
 * task id is the last segment and may not contain `/`; the session id is everything before it,
 * which is what lets a session id that itself contains a `/` round-trip.
 */
export function shellRefFromResource(resource: URI): ShellRef | undefined {
  if (resource.scheme !== SHELL_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  if (!resource.path.startsWith("/")) return undefined;
  const body = resource.path.slice(1);
  const cut = body.lastIndexOf("/");
  if (cut <= 0) return undefined;
  const sessionId = body.slice(0, cut);
  const taskId = body.slice(cut + 1);
  return sessionId && taskId ? { sessionId, taskId } : undefined;
}

/** The persisted tab, versioned so a payload this build cannot read is declined rather than guessed. */
export function serializeShellEditor(ref: ShellRef): string {
  return JSON.stringify({ v: 1, sessionId: ref.sessionId, taskId: ref.taskId });
}

export function deserializeShellEditor(raw: string): ShellRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { v, sessionId, taskId } = parsed as { v?: unknown; sessionId?: unknown; taskId?: unknown };
  if (v !== 1 || typeof sessionId !== "string" || sessionId === "" || typeof taskId !== "string" || taskId === "") return undefined;
  return { sessionId, taskId };
}

// ---------------------------------------------------------------------------
// Labels, injected the way `panes.tsx` has them injected
// ---------------------------------------------------------------------------

export type ShellLabelSource = (ref: ShellRef) => string | undefined;

let labelSource: ShellLabelSource = () => undefined;

interface ShellInputLike extends Disposable {
  readonly ref: ShellRef;
  refreshLabel(): void;
}

const openInputs = new Set<ShellInputLike>();

/**
 * Supply tab titles. `AppShell` installs a source that reads the row's label off the store at call
 * time (`sessionLabels.ts`), so this module never reaches the store either.
 */
export function setShellLabelSource(source: ShellLabelSource): void {
  labelSource = source;
  refreshShellLabels();
}

export function refreshShellLabels(): void {
  for (const input of openInputs) input.refreshLabel();
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface ShellPaneApi extends Disposable {
  /** Open this shell's tab, or focus it. No group is named: buddy mode files it as a reference. */
  open(ref: ShellRef): Promise<void>;
}

const INERT: ShellPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<ShellPaneApi> | undefined;

/**
 * Register the shell pane, its input, its resolver and its serializer.
 *
 * Called from `initSessionPanes()` beside `registerSubagentPane()`, on the same schedule and for the
 * same reason: the editor part restores its persisted layout on its own clock, and a serializer that
 * is not registered by then drops the tab silently. Memoised, and a rejection is not cached.
 */
export function registerShellPane(): Promise<ShellPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<ShellPaneApi> => {
    const [
      { EditorPane, SimpleEditorInput, RegisteredEditorPriority, registerEditor, registerEditorPane, registerEditorSerializer },
      { getService, IEditorService, IEditorGroupsService },
    ] = await Promise.all([
      import("@codingame/monaco-vscode-views-service-override"),
      import("@codingame/monaco-vscode-api"),
    ]);

    class ShellEditorInput extends SimpleEditorInput implements ShellInputLike {
      static readonly ID = SHELL_EDITOR_TYPE_ID;
      private lastLabel: string | undefined;

      constructor(readonly ref: ShellRef) {
        super(shellResource(ref));
        this.refreshLabel();
      }

      get typeId(): string {
        return ShellEditorInput.ID;
      }

      override getName(): string {
        return labelSource(this.ref) ?? this.ref.taskId;
      }

      /** Cut to tooltip length for the hovers, like `SessionEditorInput.getTitle` (#976). */
      override getTitle(verbosity?: number): string {
        return editorTitle(this.getName(), verbosity);
      }

      override getDescription(verbosity?: number): string {
        return editorTitle(this.getName(), verbosity);
      }

      /** A command's output, not a file - opts the tab out of the file icon theme. */
      override getIcon() {
        return { id: "terminal" };
      }

      /** Compared first, for `SessionEditorInput.refreshLabel`'s reason: `setName` is not free. */
      refreshLabel(): void {
        const next = this.getName();
        if (next === this.lastLabel) return;
        this.lastLabel = next;
        this.setName(next);
      }

      override matches(other: unknown): boolean {
        return (
          other === this ||
          (other instanceof ShellEditorInput && other.ref.sessionId === this.ref.sessionId && other.ref.taskId === this.ref.taskId)
        );
      }

      override toUntyped() {
        return { resource: this.resource!, options: { override: SHELL_EDITOR_TYPE_ID } };
      }
    }

    const panes = new Map<object, { ref: ShellRef; portal: PortalHandle }>();

    class ShellEditorPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(SHELL_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        // Not `cadre-session-pane`, for `subagentPane.tsx`'s reason: buddy mode's stylesheet
        // reads that class as "the chat's group" and hides the group's tabs.
        host.className = "cadre-shell-pane";
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-shell-pane", "");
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
        this.render((input as ShellEditorInput).ref);
      }

      private render(ref: ShellRef): void {
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-id", ref.sessionId);
        host.setAttribute("data-task-id", ref.taskId);
        // Keyed so a pane retargeted at another shell starts a fresh poller rather than appending
        // one command's output to another's.
        const node = <ShellPanel key={`${ref.sessionId}/${ref.taskId}`} sessionId={ref.sessionId} taskId={ref.taskId} />;
        const entry = panes.get(this);
        if (entry) {
          entry.ref = ref;
          entry.portal.update(node);
        } else {
          panes.set(this, { ref, portal: addPortal(host, node) });
        }
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-session-id");
        this.host?.removeAttribute("data-task-id");
        super.clearInput();
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        // Synchronous, and before `super.dispose()` removes the container - see `portals.tsx`.
        this.unmount();
        super.dispose();
      }

      private unmount(): void {
        const entry = panes.get(this);
        if (!entry) return;
        entry.portal.dispose();
        panes.delete(this);
      }
    }

    function track(input: ShellEditorInput): ShellEditorInput {
      openInputs.add(input);
      input.onWillDispose(() => openInputs.delete(input));
      return input;
    }

    /** The live input for a shell already open somewhere, so a second open focuses rather than duplicates. */
    function findInput(groups: { readonly editors: readonly unknown[] }[], ref: ShellRef): ShellEditorInput | undefined {
      for (const group of groups) {
        for (const editor of group.editors) {
          if (editor instanceof ShellEditorInput && editor.ref.sessionId === ref.sessionId && editor.ref.taskId === ref.taskId) return editor;
        }
      }
      return undefined;
    }

    const groupsService = await getService(IEditorGroupsService);
    const editorService = await getService(IEditorService);
    const groups = () => groupsService.groups as unknown as { readonly editors: readonly unknown[] }[];

    // Thunks, for `panes.tsx`'s reason: a literal would evaluate every registration before anything
    // could hold the first one's handle, and all three throw on a duplicate id.
    const registrations: Disposable[] = [];
    const pending: (() => Disposable)[] = [
      () => registerEditorPane(SHELL_EDITOR_TYPE_ID, "Shell", ShellEditorPane, [ShellEditorInput]),
      () =>
        registerEditor(
          SHELL_RESOURCE_GLOB,
          {
            id: SHELL_EDITOR_TYPE_ID,
            label: "Shell",
            priority: {
              editor: RegisteredEditorPriority.exclusive,
              diff: RegisteredEditorPriority.exclusive,
              merge: RegisteredEditorPriority.exclusive,
            },
          },
          { canSupportResource: (resource: URI) => shellRefFromResource(resource) !== undefined },
          {
            createEditorInput: ({ resource }: { resource: URI }) => {
              const ref = shellRefFromResource(resource);
              if (!ref) throw new Error(`not a shell resource: ${resource.toString()}`);
              return { editor: findInput(groups(), ref) ?? track(new ShellEditorInput(ref)) };
            },
          } as unknown as Parameters<typeof registerEditor>[3],
        ),
      () =>
        registerEditorSerializer(
          SHELL_EDITOR_TYPE_ID,
          class {
            canSerialize(): boolean {
              return true;
            }
            serialize(editor: unknown): string {
              return serializeShellEditor((editor as ShellEditorInput).ref);
            }
            /** Restores whatever it can read; `ShellPanel` explains a shell the transcript no longer names. */
            deserialize(_instantiationService: unknown, raw: string) {
              const ref = deserializeShellEditor(raw);
              return ref ? track(new ShellEditorInput(ref)) : undefined;
            }
          } as unknown as Parameters<typeof registerEditorSerializer>[1],
        ),
    ];
    try {
      for (const register of pending) registrations.push(register());
    } catch (err) {
      for (const entry of registrations.splice(0)) entry.dispose();
      throw err;
    }

    return {
      async open(ref) {
        const existing = findInput(groups(), ref);
        // No group named: `directBuddyOpens` files a reference into the right column and makes the
        // column if it is not there. In workbench mode VS Code chooses, as for any file.
        await editorService.openEditor((existing ?? track(new ShellEditorInput(ref))) as never, { pinned: true } as never);
      },
      dispose() {
        for (const entry of registrations.splice(0)) entry.dispose();
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // Not cached: `??=` would hand the same failure to every later caller for the life of the page.
    registration = undefined;
    throw err;
  });
  return registration;
}

/** Open (or focus) a shell's tab. Resolves once the editor is open; a no-op without a workbench. */
export async function openShellEditor(sessionId: string, taskId: string): Promise<void> {
  await (await registerShellPane()).open({ sessionId, taskId });
}
