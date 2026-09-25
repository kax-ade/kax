import { useEffect, useState } from "react";
import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import { t as tStatic, useT } from "../../i18n/index.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { APP_BUILD } from "../../platform/buildVersion.js";
import { CopyDiagnostics } from "../CopyDiagnostics.js";
import { buildDiagnostics, describeServerRequests, homeFromStateDir } from "../../diagnostics/bundle.js";
import { clientTransportLog } from "../../diagnostics/clientLog.js";

export function AboutSettings() {
  const t = useT();
  const platform = usePlatform();
  const [version, setVersion] = useState("dev");
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const servers = useSessionState((s) => s.servers);
  const daemon = useLocalDaemonControls();

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const v = await platform.getAppVersion();
        if (!cancelled) setVersion(v);
      } catch {
        /* keep "dev" fallback */
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [platform]);

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-display text-lg font-semibold tracking-tight">CADRE</div>
        <div className="text-xs text-muted-foreground">
          {t("settings.about.tagline")}
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        {t("settings.about.version")} <span className="font-mono text-foreground">{version}</span>
      </div>
      <div className="text-xs text-muted-foreground">
        {t("settings.about.connection")} <span className="text-foreground">{connection}</span>
        {transportMode ? <> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {transportMode.mode}</> : null}
      </div>
      <div>
        <CopyDiagnostics
          className="h-control rounded-md border border-border px-3 text-sm hover:bg-accent"
          // The daemon's log is fetched on request, not kept: the preview asks for it when it opens,
          // and re-renders with it when it lands.
          onOpen={() => { if (daemon.available) daemon.loadLogs(); }}
          build={() => {
            const info = daemon.status?.info;
            const stateDir = info?.stateDir ?? daemon.paths?.stateDir;
            const daemonLog = daemon.logLines ?? daemon.status?.error?.logTail ?? null;
            return buildDiagnostics({
              appVersion: version,
              appBuild: APP_BUILD,
              engine: info
                ? { cadreVersion: info.cadreVersion, protocolVersion: info.protocolVersion, build: info.build }
                : null,
              engineNote: daemon.available
                ? tStatic("misc.diagnostics.engineNotRunning")
                : tStatic("misc.diagnostics.engineUnavailable"),
              platform: typeof navigator === "undefined" ? "unknown" : `${navigator.platform} — ${navigator.userAgent}`,
              relayUrls: servers.map((server) => server.relayUrl),
              transportMode: transportMode?.mode,
              transportLog: clientTransportLog(),
              daemonLog,
              // A failed read lands in `actionError`, not `logLines`; without this the note would
              // say "loading..." for ever and that is what would be copied.
              daemonLogNote: !daemon.available
                ? tStatic("misc.diagnostics.logUnavailable")
                : daemon.actionError
                  ? tStatic("misc.diagnostics.logFailed", { reason: daemon.actionError })
                  : tStatic("misc.diagnostics.logLoading"),
              lastServerRequestId: describeServerRequests(),
              homeDir: homeFromStateDir(stateDir),
              now: new Date(),
            });
          }}
        />
      </div>
    </div>
  );
}
