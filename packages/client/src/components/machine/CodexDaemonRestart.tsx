import { useState } from "react";
import { RotateCw } from "lucide-react";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog.js";

export function CodexDaemonRestart({ machineId, disabled }: { machineId: string; disabled: boolean }) {
  const t = useT();
  const controller = useController();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();

  async function restart() {
    if (disabled || pending) return;
    setConfirming(false);
    setPending(true);
    setResult(undefined);
    try {
      await controller.restartMachineCodexDaemon(machineId);
      setResult({ ok: true, message: t("machine.providers.codexDaemon.restarted") });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Button variant="outline" size="xs" className="h-auto min-h-6 max-w-full justify-start whitespace-normal text-left" disabled={disabled || pending} onClick={() => setConfirming(true)}>
        <RotateCw className={pending ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden />
        {t(pending ? "machine.providers.codexDaemon.restarting" : "machine.providers.codexDaemon.restart")}
      </Button>
      {result ? (
        <p role={result.ok ? "status" : "alert"} className={`break-words text-xs ${result.ok ? "text-muted-foreground" : "text-destructive"}`}>
          {result.message}
        </p>
      ) : null}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent showCloseButton={false} className="max-w-md">
          <DialogHeader><DialogTitle>{t("machine.providers.codexDaemon.restart")}</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">{t("machine.providers.codexDaemon.confirmBody")}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirming(false)}>{t("machine.providers.codexDaemon.cancel")}</Button>
            <Button disabled={disabled || pending} onClick={() => void restart()}>{t("machine.providers.codexDaemon.confirm")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
