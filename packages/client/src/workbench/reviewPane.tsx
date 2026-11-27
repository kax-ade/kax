/**
 * The Review tab: a session's file edits, as an editor of its own kind in the right-hand panel.
 *
 * The shape is `subagentPane.tsx`'s, which explains each move: a `SimpleEditorInput` under a scheme
 * of its own (`cadre-review:/<sessionId>`), so buddy mode files it as a *reference* - opened in the
 * right group, remembered per session (I4), put away when the reader switches chats - an `EditorPane`
 * that mounts `ReviewView` through `addPortal`, a resolver so buddy mode's memory can reopen it from
 * its resource, and a serializer so an open Review tab survives a reload.
 *
 * **One tab per session.** Which slice it shows (a turn, a tool call, the session) and which file to
 * bring into view are carried by `diff/reviewTarget.ts`, not by the resource: every way into the
 * Review retargets the one tab, as Codex's does.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { ReviewView } from "../components/diff/ReviewView.js";
import { t } from "../i18n/index.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";

interface Disposable {
  dispose(): void;
}

export const REVIEW_SCHEME = "cadre-review";
export const REVIEW_EDITOR_TYPE_ID = "cadre.reviewEditor";
const REVIEW_RESOURCE_GLOB = `${REVIEW_SCHEME}:/**`;

/** The id goes in the path, not the authority, which `URI.toString()` would lower-case. */
export function reviewResource(sessionId: string): URI {
  return URI.from({ scheme: REVIEW_SCHEME, path: `/${sessionId}` });
}

/** The session a `cadre-review:` resource names; only the canonical form is accepted. */
export function reviewRefFromResource(resource: URI): { sessionId: string } | undefined {
  if (resource.scheme !== REVIEW_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  if (!resource.path.startsWith("/")) return undefined;
  const sessionId = resource.path.slice(1);
  return sessionId ? { sessionId } : undefined;
}

export function serializeReviewEditor(ref: { sessionId: string }): string {
  return JSON.stringify({ v: 1, sessionId: ref.sessionId });
}

export function deserializeReviewEditor(raw: string): { sessionId: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { v, sessionId } = parsed as { v?: unknown; sessionId?: unknown };
  if (v !== 1 || typeof sessionId !== "string" || sessionId === "") return undefined;
  return { sessionId };
}

export interface ReviewPaneApi extends Disposable {
  /** Open this session's Review tab, or focus it. No group is named: buddy mode files it as a reference. */
  open(sessionId: string): Promise<void>;
}

const INERT: ReviewPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<ReviewPaneApi> | undefined;

/**
 * Register the Review pane, its input, its resolver and its serializer. Called from
 * `initSessionPanes()` beside the subagent pane, for that pane's reason: a serializer registered
 * after the editor part restores its layout drops a persisted tab silently.
 */
export function registerReviewPane(): Promise<ReviewPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<ReviewPaneApi> => {
    const [
      { EditorPane, SimpleEditorInput, RegisteredEditorPriority, registerEditor, registerEditorPane, registerEditorSerializer },
      { getService, IEditorService, IEditorGroupsService },
    ] = await Promise.all([
      import("@codingame/monaco-vscode-views-service-override"),
      import("@codingame/monaco-vscode-api"),
    ]);

    class ReviewEditorInput extends SimpleEditorInput {
      static readonly ID = REVIEW_EDITOR_TYPE_ID;

      constructor(readonly sessionId: string) {
        super(reviewResource(sessionId));
        this.setName(t("session.review.tabTitle"));
      }

      get typeId(): string {
        return ReviewEditorInput.ID;
      }

      override getName(): string {
        return t("session.review.tabTitle");
      }

      /** A review, not a file - opts the tab out of the file icon theme. */
      override getIcon() {
        return { id: "diff-multiple" };
      }

      override matches(other: unknown): boolean {
        return other === this || (other instanceof ReviewEditorInput && other.sessionId === this.sessionId);
      }

      override toUntyped() {
        return { resource: this.resource!, options: { override: REVIEW_EDITOR_TYPE_ID } };
      }
    }

    const panes = new Map<object, PortalHandle>();

    class ReviewEditorPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(REVIEW_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.className = "cadre-review-pane";
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-review-pane", "");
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
        const host = this.host;
        if (!host) return;
        const sessionId = (input as ReviewEditorInput).sessionId;
        host.setAttribute("data-session-id", sessionId);
        const node = <ReviewView key={sessionId} sessionId={sessionId} />;
        const portal = panes.get(this);
        if (portal) portal.update(node);
        else panes.set(this, addPortal(host, node));
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-session-id");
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
        const portal = panes.get(this);
        if (!portal) return;
        portal.dispose();
        panes.delete(this);
      }
    }

    function findInput(groups: { readonly editors: readonly unknown[] }[], sessionId: string): ReviewEditorInput | undefined {
      for (const group of groups) {
        for (const editor of group.editors) {
          if (editor instanceof ReviewEditorInput && editor.sessionId === sessionId) return editor;
        }
      }
      return undefined;
    }

    const groupsService = await getService(IEditorGroupsService);
    const editorService = await getService(IEditorService);
    const groups = () => groupsService.groups as unknown as { readonly editors: readonly unknown[] }[];

    const registrations: Disposable[] = [];
    const pending: (() => Disposable)[] = [
      () => registerEditorPane(REVIEW_EDITOR_TYPE_ID, t("session.review.tabTitle"), ReviewEditorPane, [ReviewEditorInput]),
      () =>
        registerEditor(
          REVIEW_RESOURCE_GLOB,
          {
            id: REVIEW_EDITOR_TYPE_ID,
            label: t("session.review.tabTitle"),
            priority: {
              editor: RegisteredEditorPriority.exclusive,
              diff: RegisteredEditorPriority.exclusive,
              merge: RegisteredEditorPriority.exclusive,
            },
          },
          { canSupportResource: (resource: URI) => reviewRefFromResource(resource) !== undefined },
          {
            createEditorInput: ({ resource }: { resource: URI }) => {
              const ref = reviewRefFromResource(resource);
              if (!ref) throw new Error(`not a review resource: ${resource.toString()}`);
              return { editor: findInput(groups(), ref.sessionId) ?? new ReviewEditorInput(ref.sessionId) };
            },
          } as unknown as Parameters<typeof registerEditor>[3],
        ),
      () =>
        registerEditorSerializer(
          REVIEW_EDITOR_TYPE_ID,
          class {
            canSerialize(): boolean {
              return true;
            }
            serialize(editor: unknown): string {
              return serializeReviewEditor({ sessionId: (editor as ReviewEditorInput).sessionId });
            }
            deserialize(_instantiationService: unknown, raw: string) {
              const ref = deserializeReviewEditor(raw);
              return ref ? new ReviewEditorInput(ref.sessionId) : undefined;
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
      async open(sessionId) {
        const existing = findInput(groups(), sessionId);
        await editorService.openEditor((existing ?? new ReviewEditorInput(sessionId)) as never, { pinned: true } as never);
      },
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

/** Open (or focus) a session's Review tab. A no-op without a workbench. */
export async function openReviewEditor(sessionId: string): Promise<void> {
  await (await registerReviewPane()).open(sessionId);
}
