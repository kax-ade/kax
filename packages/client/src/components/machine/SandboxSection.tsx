import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import type { SandboxStatus } from "../../platform/localDaemon.js";
import { Button } from "../ui/button.js";
import { TerminalOutput } from "../ui/TerminalOutput.js";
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

  return (
    <section aria-labelledby="machine-sandbox-heading" className="flex h-full min-h-0 flex-col gap-3 text-sm">
      <div className={`flex min-h-0 flex-1 flex-wrap items-start gap-3 border border-divider p-4 ${busy || log ? "content-start" : ""}`}>
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 id="machine-sandbox-heading" className="font-medium">{t("settings.quickSetup.sandbox")}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {status?.ready ? t("settings.quickSetup.sandboxReady") : t("settings.quickSetup.sandboxNeedsSetup")}
          </p>
          {status?.reason || error ? <p role={error || !status?.ready ? "alert" : "status"} className={`mt-1 break-words text-xs ${error || !status?.ready ? "text-destructive" : "text-warn"}`}>{error ?? status?.reason}</p> : null}
        </div>
        {error ? <Tooltip label={t("settings.quickSetup.refresh")}><Button variant="ghost" size="icon" aria-label={t("settings.quickSetup.refresh")} disabled={busy} onClick={() => void refresh()}><RefreshCw className="size-4" aria-hidden /></Button></Tooltip> : null}
        {!confirmRemoval ? <>
          {!status?.ready ? <Button variant="outline" disabled={busy} onClick={() => void setup()}>{busy ? t("settings.quickSetup.sandboxSettingUp") : t("settings.quickSetup.sandboxSetup")}</Button> : null}
          {status?.runtime && daemon.uninstallSandbox ? <Button variant="outline" disabled={busy} onClick={() => setConfirmRemoval(true)}><Trash2 className="size-4" aria-hidden />{t("settings.quickSetup.sandboxUninstall")}</Button> : null}
        </> : <div className="w-full space-y-3">
          <p>{t("settings.quickSetup.sandboxUninstallConfirm")}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setConfirmRemoval(false)}>{t("settings.quickSetup.sandboxUninstallCancel")}</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void uninstall()}><Trash2 className="size-4" aria-hidden />{removing ? t("settings.quickSetup.sandboxUninstalling") : t("settings.quickSetup.sandboxUninstall")}</Button>
          </div>
        </div>}
        {busy || log ? <div className="flex min-h-0 w-full basis-full flex-1 flex-col border-t border-divider pt-3 text-xs text-muted-foreground">
          {busy ? <p role="status" aria-live="polite">{removing ? t("settings.quickSetup.sandboxUninstalling") : t("settings.quickSetup.sandboxSettingUp")}</p> : null}
          {log ? <TerminalOutput role="log" className="mt-2 min-h-0 flex-1" aria-label={t("misc.replyCommand.output")} value={log} /> : null}
        </div> : null}
      </div>
    </section>
  );
}
