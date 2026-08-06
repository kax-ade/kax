import { useEffect, useRef, useState } from "react";
import type { FileSystem } from "../fs/types.js";
import { MonacoEditor } from "../editor/MonacoEditor.js";
import { filePanelId } from "../dock/controller.js";
import { failPanel } from "../workbench/registry.js";

const MAX_BYTES = 2_000_000;

function languageFor(path: string): string | undefined {
  const ext = path.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    json: "json", md: "markdown", css: "css", html: "html", rs: "rust",
    py: "python", go: "go", sh: "shell", yml: "yaml", yaml: "yaml", toml: "ini",
  };
  return ext ? map[ext] : undefined;
}

/**
 * The model URI for a path. `#` and `?` must be escaped or Uri.parse reads them
 * as a fragment/query and the model lands under a different key than the one the
 * openEditor bridge asks for (design doc 4.6).
 */
function uriFor(path: string): string {
  const p = path.replace(/\\/g, "/").replace(/^\//, "").replace(/[#?]/g, encodeURIComponent);
  return `file:///${p}`;
}

export function EditorPanel({
  fs, path, mode = "dark", onDirtyChange,
}: { fs: FileSystem; path: string; mode?: "light" | "dark"; onDirtyChange?: (dirty: boolean) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const dirtyRef = useRef(false);
  const textRef = useRef("");
  // Set while this component writes the buffer itself. The editor cannot tell a
  // user edit from a programmatic one, and a false dirty flag is not cosmetic:
  // params.dirty is serialized into the persisted dockLayout, so it would
  // survive a restart (design doc 5.2).
  const syncingRef = useRef(false);
  // Keep the latest callback in a ref so it is NOT an effect dependency - callers
  // pass unstable inline functions, and re-running the load effect on every parent
  // render would flash to "Loading..." and discard the unsaved buffer.
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;

  useEffect(() => {
    let alive = true;
    const panelId = filePanelId(path);
    setText(null); setError(null); setTooBig(false); dirtyRef.current = false; onDirtyRef.current?.(false);
    (async () => {
      try {
        const s = await fs.stat(path);
        if (s.size > MAX_BYTES) {
          // No editor will ever register for this panel; tell the registry so an
          // openEditor waiter settles instead of pending forever (design doc 4.3).
          if (alive) { setTooBig(true); failPanel(panelId); }
          return;
        }
        const content = await fs.readFile(path);
        if (alive) {
          syncingRef.current = true;
          setText(content); textRef.current = content;
          syncingRef.current = false;
        }
      } catch (e) {
        if (alive) { setError(e instanceof Error ? e.message : String(e)); failPanel(panelId); }
      }
    })();
    return () => { alive = false; };
  }, [fs, path]);

  function setDirty(d: boolean) { if (dirtyRef.current !== d) { dirtyRef.current = d; onDirtyRef.current?.(d); } }

  function onEditorChange(next: string) {
    if (syncingRef.current) return;   // our own write, not a user edit
    textRef.current = next;
    setText(next);
    setDirty(true);
  }

  async function save() {
    try { await fs.writeFile(path, textRef.current); setDirty(false); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  if (tooBig) return <div className="p-3 text-sm text-muted-foreground">Can't preview this file (too large).</div>;
  if (error) return <div className="p-3 text-sm text-destructive">{error}</div>;
  if (text === null) return <div className="p-3 text-sm text-muted-foreground">Loading...</div>;

  return (
    <div
      className="h-full"
      onKeyDown={(e) => {
        // Real Monaco saves through its own action, so correctness must not
        // depend on it swallowing the keystroke. This handler exists only for
        // the mocked editor and steps aside for the real one (design doc 5.1).
        if ((e.target as HTMLElement).closest?.(".monaco-editor")) return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); }
      }}
    >
      <MonacoEditor
        value={text}
        language={languageFor(path)}
        panelId={filePanelId(path)}
        uri={uriFor(path)}
        theme={mode === "light" ? "cadre-light" : "cadre-dark"}
        onChange={onEditorChange}
        onSave={() => void save()}
      />
    </div>
  );
}
