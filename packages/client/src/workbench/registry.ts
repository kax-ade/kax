import type * as monaco from "monaco-editor";

// monaco-editor exposes ICodeEditor inside its `editor` namespace rather than as
// a top-level export, so alias it once instead of spelling it out everywhere.
type ICodeEditor = monaco.editor.ICodeEditor;

type Deferred = { resolve: (e: ICodeEditor | undefined) => void };

export interface EditorRegistry {
  /** Register a panel's editor. Returns a disposer that clears it if still current. */
  registerEditor(panelId: string, editor: ICodeEditor): () => void;
  /** Resolve the panel's editor, or undefined if the panel never produces one. */
  awaitEditor(panelId: string): Promise<ICodeEditor | undefined>;
  /** The panel will never produce an editor (removed, too large, or errored). */
  failPanel(panelId: string): void;
}

export function createRegistry(): EditorRegistry {
  // gen supersedes stale entries: under StrictMode the first mount's cleanup can
  // run after the second mount has already registered, and that cleanup must not
  // clear the live editor.
  const editors = new Map<string, { gen: number; editor: ICodeEditor }>();
  const waiters = new Map<string, Deferred[]>();
  let nextGen = 1;

  function settle(panelId: string, value: ICodeEditor | undefined) {
    const queued = waiters.get(panelId);
    if (!queued) return;
    waiters.delete(panelId);
    for (const w of queued) w.resolve(value);
  }

  return {
    registerEditor(panelId, editor) {
      const gen = nextGen++;
      editors.set(panelId, { gen, editor });
      settle(panelId, editor);
      return () => {
        if (editors.get(panelId)?.gen === gen) editors.delete(panelId);
      };
    },

    awaitEditor(panelId) {
      const current = editors.get(panelId);
      if (current) return Promise.resolve(current.editor);
      return new Promise<ICodeEditor | undefined>((resolve) => {
        const queued = waiters.get(panelId) ?? [];
        queued.push({ resolve });
        waiters.set(panelId, queued);
      });
    },

    failPanel(panelId) {
      editors.delete(panelId);
      settle(panelId, undefined);
    },
  };
}

/** Process-wide registry used by the bridge and the editor leaf. */
export const registry = createRegistry();
export const { registerEditor, awaitEditor, failPanel } = registry;
