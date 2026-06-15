import { useController, useSessionState } from "../react/context.js";
import { RelayControls } from "./RelayControls.js";
import { ThemeControls } from "./ThemeControls.js";

const DOT: Record<string, string> = {
  connected: "text-ok",
  connecting: "text-warn",
  reconnecting: "text-warn",
  error: "text-destructive",
  disconnected: "text-muted-foreground",
};

export function ConnectionBar() {
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  const url = useSessionState((s) => s.daemonUrl);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode?.mode === "p2p" ? "P2P" : transportMode?.mode === "relay" ? "Relay" : "Direct";

  return (
    <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
      <span className="font-display text-base font-semibold tracking-tight">CADRE</span>
      <span className={`text-[10px] ${DOT[connection] ?? "text-muted-foreground"}`}>●</span>
      <span className="font-mono text-xs text-muted-foreground">{url}</span>
      {connection === "connected" && transportMode ? (
        <span aria-label="transport" className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
          <span>{transportLabel}</span>
          {transportMode.relayOnly === true ? <span className="text-[10px]">relay-only</span> : null}
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        <RelayControls />
        <ThemeControls />
        {connection === "connected" ? (
          <button
            className="rounded-md border border-border px-3 py-1 text-sm hover:bg-accent"
            onClick={() => void controller.disconnect()}
          >
            Disconnect
          </button>
        ) : (
          <button
            className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:opacity-90"
            onClick={() => void controller.connect()}
          >
            Connect
          </button>
        )}
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    </div>
  );
}
