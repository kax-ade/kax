import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor";
import { registerEditor } from "../workbench/registry.js";
import { workbenchReady } from "../workbench/services.js";
import "./monacoSetup.js";

export interface MonacoEditorProps {
  value: string;
  language?: string;
  /** Panel id, so the openEditor bridge can find this editor. */
  panelId: string;
  /** File URI, so a service request for the same file resolves to this model. */
  uri: string;
  theme?: string;
  onChange: (value: string) => void;
  onSave?: () => void;
}

export function MonacoEditor({ value, language, panelId, uri, theme, onChange, onSave }: MonacoEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Keep the latest callbacks in refs: they are inline lambdas from the panel,
  // and re-creating the editor on every parent render would lose cursor state.
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave); onSaveRef.current = onSave;
  // `value` seeds the model once, at creation. After that the model is the
  // source of truth and `value` is only ever the text we last reported through
  // onChange, so re-applying it would be a no-op that costs the undo stack.
  const valueRef = useRef(value); valueRef.current = value;

  useEffect(() => {
    let disposed = false;
    const disposables: monaco.IDisposable[] = [];
    let editor: monaco.editor.IStandaloneCodeEditor | undefined;
    let model: monaco.editor.ITextModel | undefined;
    // A model the services already own must outlive this component; only one we
    // created here is ours to dispose (design doc 4.1, 5.3).
    let ownsModel = false;

    void (async () => {
      try {
        await workbenchReady();
      } catch (e) {
        // Nothing can render without services; surface it rather than leaving a
        // blank pane and an unhandled rejection.
        console.error("[workbench] editor unavailable", e);
        return;
      }
      if (disposed || !hostRef.current) return;

      const resource = monaco.Uri.parse(uri);
      const existing = monaco.editor.getModel(resource);
      model = existing ?? monaco.editor.createModel(valueRef.current, language, resource);
      ownsModel = existing === null;
      const attached = model;

      editor = monaco.editor.create(hostRef.current, {
        model: attached,
        // dockview resizes panes without firing a window resize event.
        automaticLayout: true,
        minimap: { enabled: false },
        fontFamily: "var(--font-mono)",
      });

      disposables.push(
        editor.addAction({
          id: "cadre.saveFile",
          label: "Save File",
          keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
          run: () => { onSaveRef.current?.(); },
        }),
        attached.onDidChangeContent(() => { onChangeRef.current(attached.getValue()); }),
        // Registered last so the bridge only ever sees a fully wired editor.
        { dispose: registerEditor(panelId, editor) },
      );
    })();

    return () => {
      disposed = true;
      // Order matters (design doc 5.3): listeners and the registry entry go
      // first, then the editor - which does not own the model it was handed -
      // then the model, but only if we made it.
      for (const d of disposables) d.dispose();
      editor?.dispose();
      if (ownsModel && model && !model.isDisposed()) model.dispose();
    };
    // value/theme are applied by the refs and the effect below, not by
    // re-creating the editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, uri, language]);

  useEffect(() => {
    if (!theme) return;
    let cancelled = false;
    // setTheme reaches the workbench theme service, which does not exist until
    // initialize() has resolved (design doc 6).
    void workbenchReady().then(
      () => { if (!cancelled) monaco.editor.setTheme(theme); },
      () => { /* reported by the effect above */ },
    );
    return () => { cancelled = true; };
  }, [theme]);

  return <div ref={hostRef} className="h-full w-full" data-testid="monaco-host" />;
}
