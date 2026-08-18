/**
 * What pressing **Split Editor** does, decided without a workbench.
 *
 * # Why there is a decision at all
 *
 * VS Code's Split Editor makes a group and copies the active editor into it. Buddy mode has no
 * room for that: I2 says the right group exists *iff* a non-session editor is open, so the copy
 * was moved back and the surplus group deleted, which is the flash `splitGuard.ts` was written to
 * stop. The button is still the obvious place to ask for a second column, though, so it is taken
 * over rather than refused - and what it opens is the file previewer.
 *
 * The previewer's empty state is **an editor input** (`previewPane.tsx`), not an empty group. A
 * group with no editors is precisely what I2 forbids and what the enforcement loop removes; an
 * input is a non-session editor, so the planner already files it under `reference` and already
 * makes the right group for it. That is the whole trick, and it means this module never has to
 * reason about groups appearing and disappearing - only about what is open.
 *
 * # Why it is pure
 *
 * Same reason `planBuddyLayout` is: a rule a user notices when it breaks belongs somewhere a
 * table-driven test can drive it. The workbench half - opening the input, closing it, activating a
 * group - lives in `buddyLayout.workbench.ts`, where the services are already in scope.
 */

import type { BuddyEditor, BuddySnapshot } from "./buddyLayout.js";

/** The placeholder's editor type id. `describe()` reads it to set {@link BuddyEditor.placeholder}. */
export const PREVIEW_PLACEHOLDER_TYPE_ID = "cadre.previewPlaceholder";

/**
 * The placeholder's resource - **identity, not storage**, the same rule `SESSION_SCHEME` states.
 *
 * Nothing reads it. It exists because an `EditorInput` is identified by one, and it is a scheme no
 * file system provider serves so that a stray attempt to resolve it fails loudly instead of
 * quietly opening some file.
 */
export const PREVIEW_PLACEHOLDER_RESOURCE = "cadre-preview:/empty";

/**
 * What a press should do.
 *
 * `close` carries keys rather than a count because the enforcement loop can, for a frame, have
 * more than one placeholder open (a restore racing an open), and leaving one behind would make the
 * next press a no-op from the user's side.
 *
 * `focus` names the **editor** rather than the group it was found in, for the mirror of that
 * reason: the enforcement loop moves a stray file out of the session group, so the group a file
 * sits in when a press is decided can be the chat's group by the time the press is acted on. The
 * editor is the thing that does not move; which group holds it is a question for the moment of
 * acting, and `buddyLayout.workbench.ts` answers it then.
 */
export type PreviewToggle =
  | { readonly kind: "open" }
  | { readonly kind: "close"; readonly editorKeys: readonly string[] }
  | { readonly kind: "focus"; readonly editorKey: string };

function isReference(editor: BuddyEditor): boolean {
  return editor.sessionId === undefined;
}

/**
 * Decide a press against what is currently open.
 *
 * | state | answer | why |
 * |---|---|---|
 * | a real file is open | `focus` | one press must never destroy a tab holding contents |
 * | only the placeholder | `close` | the second press on an empty previewer puts it away |
 * | nothing on the right | `open` | the previewer opens with or without a file, which is the point |
 */
export function planPreviewToggle(snapshot: BuddySnapshot): PreviewToggle {
  const references: BuddyEditor[] = [];
  for (const group of snapshot.groups) {
    for (const editor of group.editors) {
      if (isReference(editor)) references.push(editor);
    }
  }

  const file = references.find((editor) => editor.placeholder !== true);
  if (file) return { kind: "focus", editorKey: file.key };

  const placeholders = references.map((editor) => editor.key);
  if (placeholders.length > 0) return { kind: "close", editorKeys: placeholders };

  return { kind: "open" };
}
