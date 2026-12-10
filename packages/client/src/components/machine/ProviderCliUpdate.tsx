import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { MachineProviderCliPlanMsg, Vendor } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Item, ItemActions, ItemGroup } from "../ui/item.js";
import { TerminalOutput } from "../ui/TerminalOutput.js";
import { Tooltip } from "../ui/tooltip.js";
import { ProviderIcon } from "../ProviderIcon.js";
import { VENDOR_LABELS } from "./sections.js";
import { CLI_COMMANDS, describeCliProcess } from "./cliProcess.js";
import { sessionTitle } from "../session-list.js";

/**
 * **Update {{vendor}}**, done by the vendor's own CLI rather than by sending the reader to a web
 * page: `claude update` / `codex update` on the machine (`crates/cadred/src/provider_cli.rs`).
 *
 * Two steps, because the update closes **every** process of that CLI on the machine -- CADRE's own
 * chats and anything else, a terminal session or an editor's agent -- and that is not something a
 * person should find out about afterwards. Pressing the button asks the daemon what would happen;
 * the dialog shows the command and lists each process on one line -- what it is, the folder it works
 * in, its pid; only Confirm acts. The dialog then stays open and shows the command's own output as
 * the daemon streams it (`machine.providerCli.output`), and the outcome under it.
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
  /** The command's output, once one ran: the dialog shows it until the reader closes it. */
  const [log, setLog] = useState<{ command: string; text: string }>();
  const logView = useRef<HTMLTextAreaElement>(null);
  /** Whether the log follows new output: until the reader scrolls up to read something earlier. */
  const following = useRef(true);
  const sessions = useSessionState((s) => s.sessions);
  const transcripts = useSessionState((s) => s.transcripts);
  /**
   * **Which chats the update interrupts, by name (#1371).** A count told the reader how many, not
   * which, and the one they were typing into was then found "cancelled" afterwards. An id this
   * client has no row for is still listed - by id - rather than silently left out of the count.
   */
  const stoppedChats = (plan?.sessionIds ?? []).map((id) => {
    const session = sessions.get(id);
    return { id, title: session === undefined ? id : sessionTitle(session, transcripts) };
  });

  useEffect(() => {
    const pre = logView.current;
    if (pre !== null && following.current) pre.scrollTop = pre.scrollHeight;
  }, [log?.text]);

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
    setResult(undefined);
    setLog({ command: confirmed.command.join(" "), text: "" });
    following.current = true;
    setPhase("updating");
    let streamed = false;
    try {
      const done = await controller.updateProviderCli(machineId, confirmed, (text) => {
        streamed = true;
        setLog((current) => current && { ...current, text: current.text + text });
      });
      // A daemon that predates streaming sends the whole output only in the answer.
      if (!streamed && done.output) setLog((current) => current && { ...current, text: done.output ?? "" });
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
      {result && log === undefined ? (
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
                <div className="flex min-w-0 flex-col gap-1">
                  <p>{t("machine.providers.cliUpdate.sessions", { count: plan.sessions, vendor: label })}</p>
                  {stoppedChats.length > 0 ? (
                    <ul
                      aria-label={t("machine.providers.cliUpdate.chats", { vendor: label })}
                      className="max-h-32 list-disc overflow-y-auto pl-5 text-muted-foreground"
                    >
                      {stoppedChats.map((chat) => (
                        <li key={chat.id} className="truncate">{chat.title}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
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
                        <Item
                          key={row.pid}
                          role="listitem"
                          size="sm"
                          className="block rounded-none border-0 border-b border-border/60 p-0 last:border-b-0"
                        >
                          <Tooltip
                            label={[row.cwd, row.executable].filter(Boolean).join("\n") || undefined}
                            anchorClassName="block w-full min-w-0"
                            maxWidth={Number.POSITIVE_INFINITY}
                            className="whitespace-pre-line [overflow-wrap:anywhere]"
                          >
                            <div className="flex w-full min-w-0 flex-nowrap items-center gap-2 px-3 py-1.5">
                              <ProviderIcon vendor={vendor} className="size-4 shrink-0" />
                              <span className="min-w-0 max-w-[40%] shrink truncate font-medium">{row.name}</span>
                              {row.version === undefined ? null : (
                                <span className="shrink-0 text-muted-foreground">{t("machine.providers.cliUpdate.processVersion", { version: row.version })}</span>
                              )}
                              {row.cwd === undefined ? (
                                <span data-slot="process-cwd" className="min-w-0 flex-1 truncate text-xs italic text-muted-foreground">
                                  {t("machine.providers.cliUpdate.cwdUnknown")}
                                </span>
                              ) : (
                                <span data-slot="process-cwd" className="min-w-0 flex-1 truncate text-left font-mono text-xs text-muted-foreground [direction:rtl]">
                                  {/* `dir="ltr"`: the outer `rtl` only moves the ellipsis to the left, keeping the
                                      project's own folder in view; the path itself stays left to right. */}
                                  <bdi dir="ltr">{row.cwd}</bdi>
                                </span>
                              )}
                              <ItemActions>
                                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                                  {t("machine.providers.cliUpdate.processPid", { pid: row.pid })}
                                </span>
                              </ItemActions>
                            </div>
                          </Tooltip>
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
      <Dialog open={log !== undefined} onOpenChange={(open) => { if (!open && phase !== "updating") setLog(undefined); }}>
        <DialogContent showCloseButton={false} className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {phase === "updating"
                ? t("machine.providers.cliUpdate.updating", { vendor: label })
                : t("machine.providers.cliUpdate.title", { vendor: label })}
            </DialogTitle>
          </DialogHeader>
          {log === undefined ? null : (
            <div className="flex min-w-0 flex-col gap-3 text-sm">
              <code className="break-all rounded-md bg-accent px-2 py-1 font-mono text-xs">{log.command}</code>
              <TerminalOutput
                ref={logView}
                role="log"
                tabIndex={0}
                onScroll={(event) => {
                  const output = event.currentTarget;
                  following.current = output.scrollHeight - output.scrollTop - output.clientHeight < 8;
                }}
                aria-label={t("machine.providers.cliUpdate.output")}
                rows={12}
                className="min-h-48 flex-1"
                value={log.text === "" && phase === "updating" ? t("machine.providers.cliUpdate.waiting") : log.text}
              />
              {result ? (
                <p
                  role={result.ok ? "status" : "alert"}
                  className={`whitespace-pre-wrap break-words text-xs ${result.ok ? "text-muted-foreground" : "text-destructive"}`}
                >
                  {result.message}
                </p>
              ) : null}
              <div className="flex justify-end">
                <Button variant="outline" disabled={phase === "updating"} onClick={() => setLog(undefined)}>
                  {t("machine.providers.cliUpdate.close")}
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
