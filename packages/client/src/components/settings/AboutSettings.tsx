import { useEffect, useState } from "react";
import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { isTauri } from "../../theme/tauriThemes.js";

export function AboutSettings() {
  const [version, setVersion] = useState("dev");
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!isTauri()) return;
      try {
        const { getVersion } = await import("@tauri-apps/api/app");
        const v = await getVersion();
        if (!cancelled) setVersion(v);
      } catch {
        /* keep "dev" fallback */
      }
    }
    void load();
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-display text-lg font-semibold tracking-tight">CADRE</div>
        <div className="text-xs text-muted-foreground">
          Multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        Version <span className="font-mono text-foreground">{version}</span>
      </div>
      <div className="text-xs text-muted-foreground">
        Connection <span className="text-foreground">{connection}</span>
        {transportMode ? <> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {transportMode.mode}</> : null}
      </div>
    </div>
  );
}
