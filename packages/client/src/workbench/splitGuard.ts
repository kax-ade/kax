/**
 * Why Split Editor answers instead of flashing while buddy mode owns the layout.
 *
 * The Split Editor button in the editor title bar is not ours. It is registered by
 * `@codingame/monaco-vscode-view-common-service-override` (`editor.contribution.js`,
 * `appendEditorToolItem` -> `MenuRegistry.appendMenuItem(MenuId.EditorTitle, ...)`), and its
 * `when` clause is fixed at module load, so there is no key we can flip to hide it the way
 * `MARKDOWN_SIDE_AVAILABLE_KEY` hides Open Preview to the Side.
 *
 * Left alone in buddy mode it produced the bug this module exists for: `splitEditor` calls
 * `addGroup` then `copyEditor`, the enforcement loop classifies the copy as a reference editor,
 * moves it back and removes the surplus group. Sampling `.editor-group-container` every animation
 * frame through a click traced `2 -> 3 -> 2`: a column appeared and vanished, and the user was
 * left with two stacked tabs and no explanation.
 *
 * So the command is what we take over, not the button. Re-registering an id puts the new handler
 * at the head of the registry's list (`CommandsRegistry.registerCommand` unshifts) and disposing
 * the registration restores the one underneath, which makes this reversible - and it has to be,
 * because buddy mode can be switched off *and* can degrade. Taking the command rather than the
 * control also covers the routes a hidden button would have missed: `Ctrl+\`, the Alt variant on
 * the same button, and the Command Palette entries.
 */

import { reportWorkbenchProblem } from "./problems.js";

/**
 * The commands that would add an editor group, and only those.
 *
 * Three families, found by reading what each one actually calls rather than by name - the names
 * disagree with the behaviour in both directions:
 *
 * - `splitEditor*` end in `splitEditor(...)`, whose first act is `addGroup`.
 * - `newGroup*` are `AbstractCreateEditorGroupAction`, which is `addGroup` and nothing else.
 * - `duplicateActiveEditorGroup*` are `AbstractMoveCopyGroupAction` with `isMove: false`, which
 *   is `copyGroup` - a new group with the old one's editors in it.
 *
 * The last two are palette-only, so they are not what the user reported. They are here anyway
 * because they are the same bug by a different route, and a list that stopped at the button would
 * have made this docblock's first line false.
 *
 * Their near neighbours are deliberately absent: `workbench.action.splitEditorInGroup` replaces
 * the editor with a `SideBySideEditorInput` inside the group it is already in, and the
 * `workbench.action.splitEditorTo*Group` family copies into a group that exists. Buddy mode can
 * live with both, so refusing them would cost the user a working feature to fix a bug they do not
 * have.
 */
export const GROUP_ADDING_COMMANDS = [
  "workbench.action.splitEditor",
  "workbench.action.splitEditorOrthogonal",
  "workbench.action.splitEditorUp",
  "workbench.action.splitEditorDown",
  "workbench.action.splitEditorLeft",
  "workbench.action.splitEditorRight",
  "workbench.action.newGroupAbove",
  "workbench.action.newGroupBelow",
  "workbench.action.newGroupLeft",
  "workbench.action.newGroupRight",
  "workbench.action.duplicateActiveEditorGroupUp",
  "workbench.action.duplicateActiveEditorGroupDown",
  "workbench.action.duplicateActiveEditorGroupLeft",
  "workbench.action.duplicateActiveEditorGroupRight",
] as const;

export const SPLIT_UNAVAILABLE = "Split Editor needs a column the buddy layout does not have";

/**
 * No longer "switch to the Workbench layout in Settings - Appearance", because there is
 * no longer such a section: workbench mode is withdrawn from the GUI. A hint pointing at
 * a setting the reader cannot find is worse than one that only explains the refusal, so
 * this says what the layout does and stops - the two columns are the arrangement now,
 * not one of two on offer.
 */
export const SPLIT_HINT =
  "The buddy layout keeps a chat and its files in two columns and moves anything else back, " +
  "so an editor cannot be given a column of its own.";

/** Just enough of `CommandsRegistry` to install the refusal, so a test can hand over a fake. */
export interface CommandRegistryLike {
  registerCommand(command: { id: string; handler: (...args: never[]) => void }): { dispose(): void };
}

/**
 * Take over the group-adding commands; the returned function hands them back.
 *
 * Idempotent in the only sense that matters: calling it twice stacks two refusals, and disposing
 * both unwinds to the original handler in either order, because each registration removes its own
 * node. Callers still keep one disposer and call it once - see `attachBuddyLayout`.
 *
 * Newest-wins cuts both ways, so this has to be installed *after* the handlers it displaces. It
 * is, and not by luck: every id above is registered while its vendored module is evaluated, and
 * `attachBuddyLayout` does not reach this until `groupsService.mainPart.whenRestored`. Nothing
 * registers commands later - the app's one `registerExtension` call contributes a theme
 * (`theme.ts`) and there is no extension host loading anything else. A watchdog on
 * `onDidRegisterCommand` was considered and rejected: our own registration fires that event, so
 * re-asserting from it is a loop, and the risk it would guard is not one this app has.
 */
export function refuseEditorSplits(registry: CommandRegistryLike): () => void {
  const registrations = GROUP_ADDING_COMMANDS.map((id) =>
    registry.registerCommand({
      id,
      // The hint stands in for the error, exactly as the markdown pane's refusal does: this is a
      // rule being explained, not a failure, and `describeError` renders a string as its detail.
      handler: () => {
        reportWorkbenchProblem(SPLIT_UNAVAILABLE, SPLIT_HINT);
      },
    }),
  );
  return () => {
    for (const registration of registrations) registration.dispose();
  };
}
