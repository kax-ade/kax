/**
 * A person's profile, as an editor.
 *
 * # Why this needs no layout code at all
 *
 * Buddy mode's **I2** says the right group exists iff at least one non-session editor is open, and
 * holds all of them (`buddyLayout.ts`). A profile is a non-session editor, so the planner already
 * files it under `reference`, already makes the right column for it, and **I4** already remembers it
 * per session. Clicking an `@name` therefore opens a tab beside the chat without this module knowing
 * that groups exist — the same trick `previewPane.tsx` plays, and the reason a profile is an editor
 * rather than a popover.
 *
 * # How it differs from the preview placeholder
 *
 * That one *is* its own state, so its serializer carries no payload. This one is about a particular
 * person, so the `userId` is both the input's identity (two profiles for two people are two tabs;
 * two for the same person are one) and the thing its serializer has to persist.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { UserProfile } from "../components/UserProfile.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";

interface Disposable {
  dispose(): void;
}

export const PROFILE_TYPE_ID = "cadre.profile";

/**
 * Identity, not storage — the rule `SESSION_SCHEME` and `cadre-preview:` both state. No file system
 * provider serves this scheme, so a stray attempt to resolve one fails loudly instead of quietly
 * opening a file that happens to sit at that path.
 *
 * The id is encoded because a `userId` is an opaque string from a relay and nothing promises it is
 * URI-safe; a raw `#` or `?` in one would silently truncate the identity the tab is keyed on.
 */
export function profileResource(userId: string): string {
  return `cadre-profile:/${encodeURIComponent(userId)}`;
}

export interface ProfilePaneApi extends Disposable {
  open(userId: string, name?: string): Promise<void>;
}

const INERT: ProfilePaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<ProfilePaneApi> | undefined;

export function registerProfilePane(): Promise<ProfilePaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<ProfilePaneApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane, registerEditorSerializer } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );

    class ProfileInput extends SimpleEditorInput {
      static readonly ID = PROFILE_TYPE_ID;

      /**
       * `fallbackName` is the snapshot the mention carried, used when this relay cannot resolve
       * `userId`.
       *
       * **Not part of the identity**, which is why `matches` ignores it: the same person opened from
       * two messages written either side of a rename is one tab, not two.
       */
      constructor(readonly userId: string, readonly fallbackName?: string) {
        super(URI.parse(profileResource(userId)));
        this.setName(fallbackName ?? userId);
      }

      get typeId(): string {
        return ProfileInput.ID;
      }

      /**
       * Keyed on the person, so opening the same profile twice **focuses** the existing tab rather
       * than stacking a second identical one — the "create or focus" every other CADRE pane does.
       */
      override matches(other: unknown): boolean {
        return other === this || (other instanceof ProfileInput && other.userId === this.userId);
      }
    }

    const portals = new WeakMap<object, PortalHandle>();

    class ProfilePane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(PROFILE_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "auto";
        host.setAttribute("data-cadre-profile-pane", "");
        parent.appendChild(host);
        this.host = host;
      }

      /**
       * Mounted here rather than in `createEditor`, unlike the preview placeholder: the body depends
       * on *which person* the input names, and a group can retarget one input to another without
       * ever recreating the editor. Remounting on every `setInput` is what keeps a retargeted tab
       * from showing the previous person's profile.
       */
      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        const host = this.host;
        if (host === undefined) return;
        portals.get(this)?.dispose();
        const typed = input as ProfileInput;
        portals.set(this, addPortal(
          host,
          <UserProfile userId={typed.userId} fallbackName={typed.fallbackName} />,
        ));
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        // Synchronous and before `super.dispose()` detaches the container, or React is left holding
        // a subtree in a detached node — see `portals.tsx`.
        portals.get(this)?.dispose();
        portals.delete(this);
        super.dispose();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(PROFILE_TYPE_ID, "Profile", ProfilePane, [ProfileInput]),
      registerEditorSerializer(
        PROFILE_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          serialize(input: unknown): string {
            const typed = input as ProfileInput;
            return JSON.stringify({ v: 1, userId: typed.userId, name: typed.fallbackName });
          }
          deserialize(_instantiationService: unknown, raw: string) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              return undefined;
            }
            // Anything this build cannot read *exactly* is declined, which drops this one tab and
            // restores the rest — the rollback contract `sessionEditorInput.ts` spells out.
            if (typeof parsed !== "object" || parsed === null) return undefined;
            const state = parsed as { v?: unknown; userId?: unknown; name?: unknown };
            if (state.v !== 1) return undefined;
            if (typeof state.userId !== "string" || state.userId === "") return undefined;
            // The name is a decoration, so a payload without one still restores: a tab written by a
            // build predating it must not be dropped over a missing fallback.
            const name = typeof state.name === "string" && state.name !== "" ? state.name : undefined;
            return new ProfileInput(state.userId, name);
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    return {
      async open(userId: string, name?: string) {
        const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
        const editorService = await getService(IEditorService);
        // No group named: `directBuddyOpens` routes a reference into the right column and makes it
        // if it does not exist. That is the whole reason a profile is an editor.
        await editorService.openEditor(new ProfileInput(userId, name) as never, { pinned: true } as never);
      },
      dispose() {
        for (const entry of registrations) entry.dispose();
        // The memo goes with them: a workbench torn down and restarted in one page would otherwise
        // get this object back with its registrations already disposed — no pane and no serializer,
        // so the tab is dropped on the next restore.
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // Never cache a rejection: `??=` would hand the same failure to every later caller for the life
    // of the page, so a start that failed here could never be retried.
    registration = undefined;
    throw err;
  });
  return registration;
}
