import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { LocalDaemonSettings } from "../DaemonControls.js";
import { DefaultMachineName } from "./DefaultMachineName.js";
import { NodeRuntimeSettings } from "./NodeRuntimeSettings.js";
import { RelayOnlySwitch } from "../RelayOnlySwitch.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { useT, type MessageKey } from "../../i18n/index.js";

/** Keys, not labels: resolving at module scope would freeze these in the launch language. */
const TRANSPORT_LABEL_KEYS = {
  p2p: "settings.connection.transportP2p",
  relay: "settings.connection.transportRelay",
  direct: "settings.connection.transportDirect",
} as const satisfies Record<string, MessageKey>;

export function ConnectionSettings() {
  const t = useT();
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const name = useSessionState((s) => s.name);
  const setName = useSessionState((s) => s.setName);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode
    ? t(TRANSPORT_LABEL_KEYS[transportMode.mode as keyof typeof TRANSPORT_LABEL_KEYS] ?? "settings.connection.transportDirect")
    : t("settings.connection.transportUnknown");

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-daemon-url" className="text-xs font-medium text-muted-foreground">{t("settings.connection.daemonUrl")}</Label>
        <Input id="settings-daemon-url" aria-label={t("settings.connection.daemonUrlAria")} value={daemonUrl} onChange={(e) => setDaemonUrl(e.target.value)} />
        {connection === "connected" ? <span className="text-[10px] text-muted-foreground">{t("settings.connection.applyOnNextConnect")}</span> : null}
      </div>

      {/* The **person's** name, not the machine's -- which is why its help text now says so out
          loud. It sits directly above a machine-name field, and two unqualified "name" boxes in one
          column is exactly the pair a reader fills in the wrong order. */}
      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-display-name" className="text-xs font-medium text-muted-foreground">{t("settings.connection.displayName")}</Label>
        <Input id="settings-display-name" aria-label={t("settings.connection.displayNameAria")} value={name} onChange={(e) => setName(e.target.value)} />
        <span className="text-[10px] text-muted-foreground">{t("settings.connection.displayNameHint")}</span>
      </div>

      {/* This box's own name, which every workspace that has not renamed it follows. Renders
          nothing where there is no local daemon whose config it could write. */}
      <DefaultMachineName />

      {/* The bundled-daemon spec's running-daemon surface: origin, versions and the Stop it only
          offers for a daemon this session started. Renders nothing where there is no local daemon
          to manage (the web build, and any caller that did not mount `LocalDaemonProvider`). */}
      <LocalDaemonSettings />

      {/* Which Node.js that daemon runs plugin services with -- found on this machine, or chosen or
          downloaded here. Same gate as the machine name: nothing where there is no local daemon. */}
      <NodeRuntimeSettings />

      {/*
        §4.3: the switch mutates one specific server, so it renders nothing when there is none
        and nothing while a local context is active. That gate lives inside `RelayOnlySwitch` (it
        returns null without an active server) rather than being restated here, so the two
        surfaces that mount it cannot come to disagree about when it applies. The daemon URL, display
        name and status line are local mode's own settings and stay unconditional.
      */}
      <RelayOnlySwitch id="settings-relay-only" />

      <div className="text-xs text-muted-foreground">
        {t("settings.connection.status")} <span className="text-foreground">{connection}</span> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {t("settings.connection.transport")} <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}
