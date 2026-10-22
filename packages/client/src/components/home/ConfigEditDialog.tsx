import { useState } from "react";
import type { ConfigEditMsg, MachineEnvironmentFixResultMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { useController } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";

/**
 * **The confirmation before CADRE changes a vendor's config file** (#1380, owner decision 2026-10-22).
 *
 * It shows exactly what will change — the file, the key, the value now and after — and that a backup
 * is written beside the file first. Nothing is sent until the person presses Change; the daemon then
 * re-derives the edit from the file and refuses it if the value is no longer the one shown here.
 */
export function ConfigEditDialog({ machineId, edit, onDone, onClose }: {
  machineId: string;
  edit: ConfigEditMsg;
  onDone(result: MachineEnvironmentFixResultMsg): void;
  onClose(): void;
}) {
  const t = useT();
  const controller = useController();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string>();
  const change = async () => {
    setRunning(true);
    setError(undefined);
    try {
      const result = await controller.fixMachineEnvironment(
        machineId,
        { action: edit.action, target: edit.target, path: [...edit.path] },
        edit.before ?? null,
      );
      onDone(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunning(false);
    }
  };
  const value = (text: string | undefined, absent: string) => text === undefined
    ? <span className="italic text-muted-foreground">{absent}</span>
    : <code className="break-all font-mono text-xs">{text}</code>;
  return (
    <Dialog open onOpenChange={(open) => (open || running ? undefined : onClose())}>
      <DialogContent className="max-w-lg" data-testid="config-edit-dialog">
        <DialogHeader>
          <DialogTitle>{t("workspace.home.checks.edit.title")}</DialogTitle>
          <DialogDescription>{t("workspace.home.checks.edit.lead")}</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">{t("workspace.home.checks.edit.file")}</dt>
          <dd><code className="break-all font-mono text-xs" data-testid="config-edit-file">{edit.file}</code></dd>
          <dt className="text-muted-foreground">{t("workspace.home.checks.edit.key")}</dt>
          <dd><code className="break-all font-mono text-xs" data-testid="config-edit-key">{edit.key}</code></dd>
          <dt className="text-muted-foreground">{t("workspace.home.checks.edit.before")}</dt>
          <dd data-testid="config-edit-before">{value(edit.before, t("workspace.home.checks.edit.notSet"))}</dd>
          <dt className="text-muted-foreground">{t("workspace.home.checks.edit.after")}</dt>
          <dd data-testid="config-edit-after">{value(edit.after, t("workspace.home.checks.edit.removed"))}</dd>
        </dl>
        <p className="text-xs text-muted-foreground">{t("workspace.home.checks.edit.backup")}</p>
        {error === undefined ? null : <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={running} onClick={onClose}>{t("workspace.home.checks.edit.cancel")}</Button>
          <Button type="button" disabled={running} data-testid="config-edit-confirm" onClick={() => void change()}>
            {t(running ? "workspace.home.checks.edit.changing" : "workspace.home.checks.edit.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
