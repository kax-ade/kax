import { useSessionState } from "../../react/context.js";

const TRANSPORT_LABEL: Record<string, string> = { p2p: "P2P", relay: "Relay", direct: "Direct" };

export function ConnectionSettings() {
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const name = useSessionState((s) => s.name);
  const setName = useSessionState((s) => s.setName);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const relayUser = useSessionState((s) => s.relayUser);
  const setRelayUser = useSessionState((s) => s.setRelayUser);

  const transportLabel = transportMode ? (TRANSPORT_LABEL[transportMode.mode] ?? "Direct") : "—";

  return (
    <div className="flex flex-col gap-4 text-sm">
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">Daemon URL</span>
        <input
          aria-label="daemon url"
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={daemonUrl}
          onChange={(e) => setDaemonUrl(e.target.value)}
        />
        {connection === "connected" ? (
          <span className="text-[10px] text-muted-foreground">Changes apply on next connect.</span>
        ) : null}
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">Display name</span>
        <input
          aria-label="display name"
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      {relayUser ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={relayUser.relayOnly ?? false}
            onChange={(e) => setRelayUser({ ...relayUser, relayOnly: e.target.checked })}
          />
          Relay-only (hide IP from peers)
        </label>
      ) : null}

      <div className="text-xs text-muted-foreground">
        Status: <span className="text-foreground">{connection}</span> · Transport:{" "}
        <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}
