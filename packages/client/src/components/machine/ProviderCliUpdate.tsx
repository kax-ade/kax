import { useState } from "react";
import { RefreshCw } from "lucide-react";
import type { MachineProviderCliPlanMsg, Vendor } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "../ui/item.js";
import { ProviderIcon } from "../ProviderIcon.js";
import { VENDOR_LABELS } from "./sections.js";
import { CLI_COMMANDS, describeCliProcess } from "./cliProcess.js";

/**
 * **Update {{vendor}}**, done by the vendor's own CLI rather than by sending the reader to a web
 * page: `claude update` / `codex update` on the machine (`crates/cadred/src/provider_cli.rs`).
 *
 * Two steps, because the update closes **every** process of that CLI on the machine -- CADRE's own
 * chats and anything else, a terminal session or an editor's agent -- and that is not something a
 * person should find out about afterwards. Pressing the button asks the daemon what would happen;
 * the dialog shows the command and lists each process with its pid and path; only Confirm acts.
 */
export function ProviderCliUpdate({
  machineId,
  machineName,
  vendor,
  disabled,
  onUpdated,
}: {
  machineId: string;
  machineName: string;
  vendor: Vendor;
  disabled: boolean;
  /** Called after a successful update, so the page re-reads the version it shows. */
  onUpdated?: () => void;
}) {
  const t = useT();
  const controller = useController();
  const label = VENDOR_LABELS[vendor];
  const [plan, setPlan] = useState<MachineProviderCliPlanMsg>();
  const [phase, setPhase] = useState<"idle" | "checking" | "updating">("idle");
  const [result, setResult] = useState<{ ok: boolean; message: string }>();

  async function check() {
    if (disabled || phase !== "idle") return;
    setResult(undefined);
    setPhase("checking");
    try {
      setPlan(await controller.planProviderCliUpdate(machineId, vendor));
    } catch (err) {
      setResult({ ok: false, message: t("machine.providers.cliUpdate.failed", { message: errorText(err) }) });
    } finally {
      setPhase("idle");
    }
  }

  async function update() {
    if (plan === undefined) return;
    const confirmed = plan;
    setPlan(undefined);
    setPhase("updating");
    try {
      const done = await controller.updateProviderCli(machineId, confirmed);
      const lines = [t("machine.providers.cliUpdate.updated", { vendor: label, ended: done.ended })];
      if (done.survivors.length > 0) {
        lines.push(t("machine.providers.cliUpdate.survivors", {
          list: done.survivors.map((p) => `${p.pid}`).join(", "),
        }));
      }
      if (done.unconfirmed.length > 0) {
        lines.push(t("machine.providers.cliUpdate.unconfirmed", {
          vendor: label,
          list: done.unconfirmed.map((p) => `${p.pid}`).join(", "),
        }));
      }
      if (done.output) lines.push(done.output);
      setResult({ ok: done.survivors.length === 0 && done.unconfirmed.length === 0, message: lines.join("\n") });
      onUpdated?.();
    } catch (err) {
      setResult({ ok: false, message: t("machine.providers.cliUpdate.failed", { message: errorText(err) }) });
    } finally {
      setPhase("idle");
    }
  }

  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <Button variant="outline" size="sm" disabled={disabled || phase !== "idle"} onClick={() => void check()}>
        <RefreshCw className={phase === "idle" ? undefined : "animate-spin"} aria-hidden />
        {phase === "checking"
          ? t("machine.providers.cliUpdate.checking")
          : phase === "updating"
            ? t("machine.providers.cliUpdate.updating", { vendor: label })
            : t("machine.providers.executable.update", { vendor: label })}
      </Button>
      {result ? (
        <p
          role={result.ok ? "status" : "alert"}
          className={`max-w-full whitespace-pre-wrap break-words text-xs ${result.ok ? "text-muted-foreground" : "text-destructive"}`}
        >
          {result.message}
        </p>
      ) : null}
      <Dialog open={plan !== undefined} onOpenChange={(open) => { if (!open) setPlan(undefined); }}>
        <DialogContent showCloseButton={false} className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("machine.providers.cliUpdate.title", { vendor: label })}</DialogTitle>
          </DialogHeader>
          {plan === undefined ? null : (
            <div className="flex min-w-0 flex-col gap-3 text-sm">
              <p className="text-muted-foreground">
                {t("machine.providers.cliUpdate.lead", { vendor: label, machine: machineName })}
              </p>
              <code className="select-all break-all rounded-md bg-accent px-2 py-1 font-mono text-xs">
                {plan.command.join(" ")}
              </code>
              {plan.sessions > 0 ? (
                <p>{t("machine.providers.cliUpdate.sessions", { count: plan.sessions, vendor: label })}</p>
              ) : null}
              {plan.processes.length === 0 ? (
                <p className="text-muted-foreground">{t("machine.providers.cliUpdate.none", { vendor: label })}</p>
              ) : (
                <div className="flex min-w-0 flex-col gap-1">
                  <p>{t("machine.providers.cliUpdate.processes", { vendor: label })}</p>
                  <ItemGroup
                    aria-label={t("machine.providers.cliUpdate.processes", { vendor: label })}
                    className="max-h-56 overflow-y-auto rounded-md border border-border/60"
                  >
                    {plan.processes.map((process) => {
                      const row = describeCliProcess(process, CLI_COMMANDS[vendor]);
                      return (
                        <Item key={row.pid} role="listitem" size="sm" className="flex-nowrap gap-3 rounded-none border-0 border-b border-border/60 px-3 py-2 last:border-b-0" title={row.executable}>
                          <ProviderIcon vendor={vendor} className="size-4" />
                          <ItemContent className="gap-0.5">
                            <ItemTitle className="min-w-0 gap-1.5 text-sm">
                              <span className="truncate">{row.name}</span>
                              {row.version === undefined ? null : (
                                <span className="shrink-0 font-normal text-muted-foreground">{t("machine.providers.cliUpdate.processVersion", { version: row.version })}</span>
                              )}
                            </ItemTitle>
                            <ItemDescription className="line-clamp-none block truncate font-mono [direction:rtl] text-left">
                              {/* `dir="ltr"`: the outer `rtl` only moves the ellipsis to the left; the path itself
                                  must keep left-to-right order even when its first letter is Hebrew or Arabic. */}
                              <bdi dir="ltr">{row.folder}</bdi>
                            </ItemDescription>
                          </ItemContent>
                          <ItemActions>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                              {t("machine.providers.cliUpdate.processPid", { pid: row.pid })}
                            </span>
                          </ItemActions>
                        </Item>
                      );
                    })}
                  </ItemGroup>
                  <p className="text-xs text-warn">{t("machine.providers.cliUpdate.warning")}</p>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setPlan(undefined)}>
                  {t("machine.providers.cliUpdate.cancel")}
                </Button>
                <Button disabled={disabled} onClick={() => void update()}>
                  {t("machine.providers.cliUpdate.confirm")}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
