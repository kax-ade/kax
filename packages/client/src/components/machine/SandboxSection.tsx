import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import type { SandboxStatus } from "../../platform/localDaemon.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";

/** The local machine's Windows agent-process sandbox controls. */
export function SandboxSection({ onBusyChange }: { onBusyChange?: (busy: boolean) => void } = {}) {
  const t = useT();
  const platform = usePlatform();
  const [status, setStatus] = useState<SandboxStatus>();
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [error, setError] = useState<string>();
  const [log, setLog] = useState<string>();
  const [showLogs, setShowLogs] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const windows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const daemon = platform.localDaemon;

  const refresh = useCallback(async () => {
    if (!windows || daemon?.sandbox === undefined) return;
    try {
      setError(undefined);
      setStatus(await daemon.sandbox());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [daemon, windows]);

  useEffect(() => { void refresh(); }, [refresh]);

  if (!windows || daemon?.sandbox === undefined) {
    return <p className="text-sm text-muted-foreground">{t("machine.settings.sandboxUnsupported")}</p>;
  }

  const setup = async () => {
    if (busy || daemon.setupSandbox === undefined) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(undefined);
    setLog(undefined);
    setShowLogs(false);
    try {
      setLog("Starting sandbox setup…");
      const output = await daemon.setupSandbox();
      setLog(output || "Sandbox setup finished. Checking readiness…");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  const uninstall = async () => {
    if (busy || daemon.uninstallSandbox === undefined) return;
    setBusy(true);
    onBusyChange?.(true);
    setRemoving(true);
    setError(undefined);
    setLog(undefined);
    setShowLogs(false);
    try {
      setLog("Removing sandbox…");
      const output = await daemon.uninstallSandbox();
      setLog(output || "Sandbox removal finished. Checking readiness…");
      setStatus((current) => current ? { ...current, ready: false, reason: undefined } : current);
      setConfirmRemoval(false);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setRemoving(false);
      onBusyChange?.(false);
    }
  };

  const toggleLogs = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (showLogs) {
      setShowLogs(false);
      return;
    }
    setShowLogs(true);
    if (log || daemon.sandboxLogs === undefined) return;
    setLogsLoading(true);
    try {
      setLog(await daemon.sandboxLogs());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLogsLoading(false);
    }
  };

  const statusError = !status?.ready ? status?.reason : undefined;
  const message = error ?? statusError;
  const ready = status?.ready === true && error === undefined;

  return (
    <section aria-labelledby="machine-sandbox-heading" className="flex h-full min-h-0 flex-col gap-3 text-sm">
      <div className="flex min-h-0 flex-1 flex-col gap-3 border border-divider p-4">
        <div className="flex w-full min-w-0 items-start gap-3">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 id="machine-sandbox-heading" className="font-medium">{t("settings.quickSetup.sandbox")}</h2>
        </div>
        {error ? <Tooltip label={t("settings.quickSetup.refresh")}><Button variant="ghost" size="icon" aria-label={t("settings.quickSetup.refresh")} disabled={busy} onClick={() => void refresh()}><RefreshCw className="size-4" aria-hidden /></Button></Tooltip> : null}
        {!confirmRemoval ? <>
          {!status?.ready ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void setup()}>{busy ? t("settings.quickSetup.sandboxSettingUp") : t("settings.quickSetup.sandboxSetup")}</Button> : null}
          {status?.runtime && daemon.uninstallSandbox ? <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemoval(true)}><Trash2 className="size-4" aria-hidden />{t("settings.quickSetup.sandboxUninstall")}</Button> : null}
        </> : <div className="w-full space-y-3">
          <p>{t("settings.quickSetup.sandboxUninstallConfirm")}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>{t("settings.quickSetup.sandboxUninstallCancel")}</Button>
            <Button variant="destructive" size="sm" disabled={busy} onClick={() => void uninstall()}><Trash2 className="size-4" aria-hidden />{removing ? t("settings.quickSetup.sandboxUninstalling") : t("settings.quickSetup.sandboxUninstall")}</Button>
          </div>
        </div>}
        </div>
        <p className="w-full truncate whitespace-nowrap text-xs text-muted-foreground" title={t(status?.ready ? "settings.quickSetup.sandboxReady" : "settings.quickSetup.sandboxNeedsSetup")}>{t(status?.ready ? "settings.quickSetup.sandboxReady" : "settings.quickSetup.sandboxNeedsSetup")}</p>
        <div className="w-full">
          {busy ? <p role="status" aria-live="polite" className="text-xs text-muted-foreground">{removing ? t("settings.quickSetup.sandboxUninstalling") : t("settings.quickSetup.sandboxSettingUp")}</p> : ready ? <p role="status" className="text-xs text-ok">{t("settings.quickSetup.sandboxSuccess")}</p> : message ? <p role="alert" className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-destructive"><span className="min-w-0 break-words">{message}</span>{daemon.sandboxLogs ? <a href="#sandbox-detail-logs" className="shrink-0 text-primary-ink underline underline-offset-2" onClick={toggleLogs}>{t("settings.quickSetup.sandboxShowLogs")}</a> : null}</p> : null}
          {showLogs && logsLoading ? <p role="status" className="mt-2 text-xs text-muted-foreground">{t("settings.quickSetup.sandboxSettingUp")}</p> : null}
          {showLogs && !logsLoading && log ? <pre id="sandbox-detail-logs" aria-label={t("settings.quickSetup.sandboxLogAria")} className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/40 p-3 font-mono text-xs leading-5">{log}</pre> : null}
        </div>
      </div>
    </section>
  );
}
