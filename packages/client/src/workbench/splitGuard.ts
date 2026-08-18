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
 *
 * # Two answers, not one
 *
 * The takeover started as a single refusal for all fourteen ids. It is now two, because the six
 * `splitEditor*` ids have a right answer and the other eight do not:
 *
 * - **`splitEditor*` open the file previewer** (`previewColumn.ts`). The user pressing that button
 *   wants a second column, and buddy mode has one to give - the reference group. What it cannot
 *   give is a *copy of the current editor* in a *third* column, which is all the vendored handler
 *   knows how to do. So the press is answered rather than refused, and the answer is the thing the
 *   two-column layout was built to show.
 * - **`newGroup*` and `duplicateActiveEditorGroup*` still refuse.** They are palette-only, and they
 *   say "another group" / "this group again", not "preview". Quietly opening a file previewer from
 *   `workbench.action.duplicateActiveEditorGroupRight` would be a lie about what the command does,
 *   and one the user has no way to see through.
 */

import { reportWorkbenchProblem } from "./problems.js";

/**
 * The Split Editor family - the six ids behind the button, its Alt variant and the keybinding.
 *
 * Found by reading what each one calls rather than by name: all six end in `splitEditor(...)`,
 * whose first act is `addGroup`. These are the presses that now open the previewer.
 *
 * Their near neighbours are deliberately absent: `workbench.action.splitEditorInGroup` replaces
 * the editor with a `SideBySideEditorInput` inside the group it is already in, and the
 * `workbench.action.splitEditorTo*Group` family copies into a group that exists. Buddy mode can
 * live with both, so taking them over would cost the user a working feature to fix a bug they do
 * not have.
 */
export const PREVIEW_SPLIT_COMMANDS = [
  "workbench.action.splitEditor",
  "workbench.action.splitEditorOrthogonal",
  "workbench.action.splitEditorUp",
  "workbench.action.splitEditorDown",
  "workbench.action.splitEditorLeft",
  "workbench.action.splitEditorRight",
] as const;

/**
 * The commands that would add an editor group and have nothing else they could mean.
 *
 * Two families, again read rather than named:
 *
 * - `newGroup*` are `AbstractCreateEditorGroupAction`, which is `addGroup` and nothing else.
 * - `duplicateActiveEditorGroup*` are `AbstractMoveCopyGroupAction` with `isMove: false`, which
 *   is `copyGroup` - a new group with the old one's editors in it.
 *
 * Both are palette-only, so neither is the press the user reported. They are here because they are
 * the same bug by a different route, and a takeover that stopped at the button would leave it open.
 */
export const GROUP_ADDING_COMMANDS = [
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

/** Reported when the previewer itself fails to open, which is a fault rather than a rule. */
export const PREVIEW_UNAVAILABLE = "The file previewer could not be opened";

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

/** Just enough of `CommandsRegistry` to install the handlers, so a test can hand over a fake. */
export interface CommandRegistryLike {
  registerCommand(command: { id: string; handler: (...args: never[]) => void }): { dispose(): void };
}

/**
 * What a Split Editor press does, supplied by the caller that can actually do it.
 *
 * A function rather than a service so this module stays free of the workbench: the live one is in
 * `buddyLayout.workbench.ts`, which already holds the group service the toggle needs, and the test
 * one is a spy.
 */
export interface PreviewSplitActions {
  togglePreview(): void | Promise<void>;
}

/**
 * Take over the split and group-adding commands; the returned function hands them back.
 *
 * Idempotent in the only sense that matters: calling it twice stacks two handlers, and disposing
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
export function installPreviewSplit(
  registry: CommandRegistryLike,
  actions: PreviewSplitActions,
): () => void {
  /*
   * One press at a time, each reading the layout only once the one before it has finished with it.
   *
   * A press decides from what is open and then acts on that decision, so two presses that overlap
   * decide from the same reading: a double press on an empty previewer plans `open` twice and
   * leaves the column standing, when the second press was the user asking for it to go away.
   * Chaining is the whole fix, and it belongs here rather than in the toggle because it is the
   * *press* that has to queue - the toggle is only what a press does.
   *
   * Nothing awaits a command handler either, so a rejection would otherwise be an unhandled one:
   * the toggle reaching the workbench and failing is unlikely but real, and the user pressed a
   * button, so it is reported the way the refusal below is. Caught inside the chain, so a failed
   * press leaves a settled promise behind rather than a rejected one that swallows the next press.
   */
  let pending: Promise<void> = Promise.resolve();
  /*
   * A press that lands after the disposer is dropped rather than run.
   *
   * Unregistering the commands stops new presses; it says nothing about the one already in the
   * queue, which resolves a microtask later and would then act on a layout that no longer exists -
   * opening a placeholder into a workbench nobody is enforcing, where it survives into the
   * serialized layout and comes back next launch beside a real file. The press was for the layout
   * that was there when the button was pressed, so the honest answer once that layout is gone is
   * to do nothing. Found in review.
   */
  let stopped = false;
  const press = (): void => {
    pending = pending.then(async () => {
      if (stopped) return;
      try {
        await actions.togglePreview();
      } catch (err: unknown) {
        reportWorkbenchProblem(PREVIEW_UNAVAILABLE, err);
      }
    });
  };

  const registrations = [
    ...PREVIEW_SPLIT_COMMANDS.map((id) => registry.registerCommand({ id, handler: press })),
    ...GROUP_ADDING_COMMANDS.map((id) =>
      registry.registerCommand({
        id,
        // The hint stands in for the error, exactly as the markdown pane's refusal does: this is a
        // rule being explained, not a failure, and `describeError` renders a string as its detail.
        handler: () => {
          reportWorkbenchProblem(SPLIT_UNAVAILABLE, SPLIT_HINT);
        },
      }),
    ),
  ];
  return () => {
    stopped = true;
    for (const registration of registrations) registration.dispose();
  };
}
