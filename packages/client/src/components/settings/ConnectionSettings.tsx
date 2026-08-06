import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { selectActiveRelayAccount } from "../../store/context.js";
import { LocalDaemonSettings } from "../DaemonControls.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Switch } from "../ui/switch.js";

const TRANSPORT_LABEL: Record<string, string> = { p2p: "P2P", relay: "Relay", direct: "Direct" };

export function ConnectionSettings() {
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const name = useSessionState((s) => s.name);
  const setName = useSessionState((s) => s.setName);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const account = useSessionState(selectActiveRelayAccount);
  // §4.3: the toggle mutates one specific account, so it is hidden whenever no account exists
  // and while a local context is active. The daemon URL, display name and status line above are
  // local mode's own settings and stay unconditional.
  const hasRelayAccount = useSessionState((s) => s.relayAccounts.length > 0);
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const transportLabel = transportMode ? (TRANSPORT_LABEL[transportMode.mode] ?? "Direct") : "-";

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-daemon-url" className="text-xs font-medium text-muted-foreground">Daemon URL</Label>
        <Input id="settings-daemon-url" aria-label="daemon url" value={daemonUrl} onChange={(e) => setDaemonUrl(e.target.value)} />
        {connection === "connected" ? <span className="text-[10px] text-muted-foreground">Changes apply on next connect.</span> : null}
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-display-name" className="text-xs font-medium text-muted-foreground">Display name</Label>
        <Input id="settings-display-name" aria-label="display name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>

      {/* The bundled-daemon spec's running-daemon surface: origin, versions and the Stop it only
          offers for a daemon this session started. Renders nothing where there is no local daemon
          to manage (the web build, and any caller that did not mount `LocalDaemonProvider`). */}
      <LocalDaemonSettings />

      {hasRelayAccount && account ? (
        <div className="flex items-center gap-2">
          <Switch
            id="settings-relay-only"
            checked={account.relayOnly ?? false}
            onCheckedChange={(checked) => {
              const next = { ...account, relayOnly: checked };
              addRelayAccount(next);
              ensureContextForAccount(next);
            }}
            aria-label="relay-only (hide IP from peers)"
          />
          <Label htmlFor="settings-relay-only" className="text-xs text-muted-foreground">Relay-only (hide IP from peers)</Label>
        </div>
      ) : null}

      <div className="text-xs text-muted-foreground">
        Status: <span className="text-foreground">{connection}</span> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> Transport: <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}
