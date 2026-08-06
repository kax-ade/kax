// Bundle the VS Code editor build locally (offline-first for Tauri) and wire its
// workers via Vite.
//
// The standalone json/css/html/ts language workers are gone: the aliased
// @codingame/monaco-vscode-editor-api does not export them, and VS Code sources
// language features from services and extensions rather than from Monaco's
// standalone language services. Highlighting comes from TextMate grammars
// registered as built-in extensions instead.
//
// See docs/superpowers/specs/2026-08-06-vscode-services-workbench-design.md 3.3
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import textMateWorker from "@codingame/monaco-vscode-textmate-service-override/worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    // "TextMateWorker" is the label the override registers; verified against
    // its own bundle rather than assumed.
    if (label === "TextMateWorker") return new textMateWorker();
    return new editorWorker();
  },
};

export {};
