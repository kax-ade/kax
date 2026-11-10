import { useEffect, useRef } from "react";
import { UnrealBuildView } from "../../../../plugins/unreal-build/view.js";
import styles from "../../../../plugins/unreal-shared/frame.css?raw";

/** Actual plugin view with a deterministic service answer; no build tool is started. */
export function PluginSleepPreventionScenario() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    const view = new UnrealBuildView(host.current!, {
      async call(method: string) {
        if (method === "status") return { ok: true, value: { projectId: "Game/Game.uproject" } };
        if (method === "run.cancel") cancelled = true;
        if (method === "run.status" || method === "run.cancel") return { ok: true, value: {
          run: { id: "run-fixture-00112233", kind: "build", label: "Build GameEditor Development", state: cancelled ? "cancelled" : "running", elapsedSeconds: 135,
            sleepPrevention: { state: "unavailable", warning: "Sleep prevention is unavailable." } },
          errors: 0, warnings: 0, progress: { done: 8, total: 24, action: "Compile [x64] Game.cpp" },
        } };
        throw new Error(`Unexpected fixture call: ${method}`);
      },
    }, "en");
    void view.refresh();
    return () => view.dispose();
  }, []);
  return <div data-testid="plugin-sleep-prevention" style={{ maxWidth: 560, padding: 24 }}>
    <style>{styles}</style>
    <h2>Unreal Build</h2>
    <div ref={host} />
  </div>;
}
