import type { OpenEditor } from "@codingame/monaco-vscode-editor-service-override";
import type { ITextEditorOptions } from "@codingame/monaco-vscode-api/vscode/vs/platform/editor/common/editor";

import { filePanelId, type DockController } from "../dock/controller.js";
import { awaitEditor } from "./registry.js";
import { resolveTarget, type RoutableSession } from "./routing.js";
import { registerCadreThemes } from "./theme.js";

/** Grammars are built-in extensions; importing them registers their contribution. */
const GRAMMARS = [
  () => import("@codingame/monaco-vscode-typescript-basics-default-extension"),
  () => import("@codingame/monaco-vscode-javascript-default-extension"),
  () => import("@codingame/monaco-vscode-json-default-extension"),
  () => import("@codingame/monaco-vscode-markdown-basics-default-extension"),
  () => import("@codingame/monaco-vscode-css-default-extension"),
  () => import("@codingame/monaco-vscode-html-default-extension"),
  () => import("@codingame/monaco-vscode-rust-default-extension"),
  () => import("@codingame/monaco-vscode-python-default-extension"),
  () => import("@codingame/monaco-vscode-go-default-extension"),
  () => import("@codingame/monaco-vscode-shellscript-default-extension"),
  () => import("@codingame/monaco-vscode-yaml-default-extension"),
];

// The dock is created in DockArea.onReady, which happens after startup. The
// bridge must not require it to exist yet - a file-open request arriving early
// queues on this promise instead of failing.
let resolveDock: (c: DockController) => void;
const dockReady = new Promise<DockController>((r) => { resolveDock = r; });
export function setDockController(controller: DockController): void { resolveDock(controller); }

/** Session snapshot supplier, injected so this module never imports the store. */
export type SessionSource = () => { sessions: RoutableSession[]; localMachineId: string };
let readSessions: SessionSource = () => ({ sessions: [], localMachineId: "" });
export function setSessionSource(source: SessionSource): void { readSessions = source; }

// navigator.platform is deprecated but still the only synchronous signal here;
// an unknown platform folds case, which matches the two platforms that do.
const navigatorPlatform = typeof navigator === "undefined" ? "" : navigator.platform;
const caseInsensitive = navigatorPlatform === "" || /^(win|mac)/i.test(navigatorPlatform);

const openEditor: OpenEditor = async (modelRef, options) => {
  const uri = modelRef.object.textEditorModel.uri;
  const { sessions, localMachineId } = readSessions();
  const target = resolveTarget(uri.toString(), { sessions, localMachineId, caseInsensitive });
  if (!target) return undefined;

  // Waiter first: an already-open panel registers synchronously and would
  // otherwise resolve before anyone was listening.
  const pending = awaitEditor(filePanelId(target.path));
  (await dockReady).openFile(target.sessionId, target.path);

  const editor = await pending;
  if (!editor) return undefined;

  // Only ITextEditorOptions carries a selection, and OpenEditor is declared with
  // the base IEditorOptions; VS Code narrows the same way at its own call sites.
  const selection = (options as ITextEditorOptions | undefined)?.selection;
  if (selection) {
    // endLineNumber/endColumn are optional - an unset end means a caret, not a
    // range, and setSelection needs a complete one.
    const range = {
      startLineNumber: selection.startLineNumber,
      startColumn: selection.startColumn,
      endLineNumber: selection.endLineNumber ?? selection.startLineNumber,
      endColumn: selection.endColumn ?? selection.startColumn,
    };
    editor.setSelection(range);
    editor.revealRangeInCenterIfOutsideViewport(range);
  }
  if (options?.preserveFocus !== true) editor.focus();
  // sideBySide is not honoured: dockview owns placement and openFile has no
  // side-by-side mode. See the design doc 4.5.
  return editor;
};

let started: Promise<void> | undefined;

/** Initialize VS Code services exactly once for this page. */
export function initWorkbench(): Promise<void> {
  started ??= (async () => {
    // Every VS Code import is lazy. These packages ship CSS that only the Vite
    // ?inline plugin can load, so a static import would break any jsdom test
    // that transitively reaches this module - and DockArea does, for
    // setDockController (design doc 3.1).
    const [
      { initialize },
      { default: getConfigurationServiceOverride },
      { default: getEditorServiceOverride },
      { default: getFilesServiceOverride },
      { default: getKeybindingsServiceOverride },
      { default: getLanguagesServiceOverride },
      { default: getModelServiceOverride },
      { default: getQuickAccessServiceOverride },
      { default: getTextmateServiceOverride },
      { default: getThemeServiceOverride },
    ] = await Promise.all([
      import("@codingame/monaco-vscode-api"),
      import("@codingame/monaco-vscode-configuration-service-override"),
      import("@codingame/monaco-vscode-editor-service-override"),
      import("@codingame/monaco-vscode-files-service-override"),
      import("@codingame/monaco-vscode-keybindings-service-override"),
      import("@codingame/monaco-vscode-languages-service-override"),
      import("@codingame/monaco-vscode-model-service-override"),
      import("@codingame/monaco-vscode-quickaccess-service-override"),
      import("@codingame/monaco-vscode-textmate-service-override"),
      import("@codingame/monaco-vscode-theme-service-override"),
    ]);

    await initialize({
      ...getConfigurationServiceOverride(),
      ...getFilesServiceOverride(),
      ...getModelServiceOverride(),
      ...getEditorServiceOverride(openEditor),
      // Without this the standalone ILanguageService stays in place, nothing
      // handles `contributes.languages`, and every grammar extension is rejected
      // with "Unknown language in contributes.grammars.language" - leaving the
      // whole buffer one colour (design doc 3.3).
      ...getLanguagesServiceOverride(),
      ...getTextmateServiceOverride(),
      ...getThemeServiceOverride(),
      ...getKeybindingsServiceOverride(),
      ...getQuickAccessServiceOverride(),
    });
    await Promise.all(GRAMMARS.map((load) => load()));
    await registerCadreThemes();
  })();
  return started;
}

export function workbenchReady(): Promise<void> {
  return started ?? Promise.reject(new Error("initWorkbench() was never called"));
}
