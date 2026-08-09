import { Circle } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { RelayControls } from "./RelayControls.js";
import { cn } from "../lib/utils.js";
import { Button } from "./ui/button.js";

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
  // D5: RelayControls can only act on a relay account; with none it degenerates into a bare
  // join form that duplicates the rail's single sign-in entry point (D6). Hide it instead.
  const hasRelayAccount = useSessionState((s) => s.relayAccounts.length > 0);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode?.mode === "p2p" ? "P2P" : transportMode?.mode === "relay" ? "Relay" : "Direct";

  return (
    <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
      <span className="font-display text-base font-semibold tracking-tight">Gear Cadre</span>
      <Circle className={cn("h-2.5 w-2.5 fill-current", DOT[connection] ?? "text-muted-foreground")} aria-hidden />
      <span className="font-mono text-xs text-muted-foreground">{url}</span>
      {connection === "connected" && transportMode ? (
        <span aria-label="transport" className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
          <span>{transportLabel}</span>
          {transportMode.relayOnly === true ? <span className="text-[10px]">relay-only</span> : null}
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        {hasRelayAccount ? <RelayControls /> : null}
        {connection === "connected" ? (
          <Button variant="outline" size="sm" onClick={() => void controller.disconnect()}>
            Disconnect
          </Button>
        ) : (
          <Button size="sm" onClick={() => void controller.connect()}>
            Connect
          </Button>
        )}
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    </div>
  );
}
