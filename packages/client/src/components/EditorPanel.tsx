import { useEffect, useRef, useState } from "react";
import type { FileSystem } from "../fs/types.js";
import { MonacoEditor } from "../editor/MonacoEditor.js";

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

export function EditorPanel({
  fs, path, mode = "dark", onDirtyChange,
}: { fs: FileSystem; path: string; mode?: "light" | "dark"; onDirtyChange?: (dirty: boolean) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const dirtyRef = useRef(false);
  const textRef = useRef("");
  // Keep the latest callback in a ref so it is NOT an effect dependency - callers
  // pass unstable inline functions, and re-running the load effect on every parent
  // render would flash to "Loading..." and discard the unsaved buffer.
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;

  useEffect(() => {
    let alive = true;
    setText(null); setError(null); setTooBig(false); dirtyRef.current = false; onDirtyRef.current?.(false);
    (async () => {
      try {
        const s = await fs.stat(path);
        if (s.size > MAX_BYTES) { if (alive) setTooBig(true); return; }
        const content = await fs.readFile(path);
        if (alive) { setText(content); textRef.current = content; }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { alive = false; };
  }, [fs, path]);

  function setDirty(d: boolean) { if (dirtyRef.current !== d) { dirtyRef.current = d; onDirtyRef.current?.(d); } }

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
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }}
    >
      <MonacoEditor
        value={text}
        language={languageFor(path)}
        theme={mode === "light" ? "vs" : "vs-dark"}
        onChange={(v) => { textRef.current = v; setText(v); setDirty(true); }}
      />
    </div>
  );
}
