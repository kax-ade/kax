import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useOptionalController, useOptionalSessionState } from "../../react/context.js";
import { selectViewerUserId } from "../../store/context.js";
import { useTranscriptSessionId } from "./transcriptSession.js";
import { useT } from "../../i18n/index.js";
import { FOCUS_RING } from "../ui/focus.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";
import { TerminalOutput } from "../ui/TerminalOutput.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.js";
import { TerminalFocusHint, useTerminalFocusEscape } from "../terminal/focusEscape.js";
import type { TerminalSink, TerminalSinkFactory } from "../terminal/sink.js";
import type { ReplyCommandClient, CommandRun } from "../../replyCommands/client.js";

const ReplyContext = createContext<{ messageId: string; part: number; settled: boolean } | undefined>(undefined);
export function ReplyCommandProvider({ messageId, part, settled, children }: { messageId: string; part: number; settled: boolean; children: ReactNode }) {
  return <ReplyContext.Provider value={{ messageId, part, settled }}>{children}</ReplyContext.Provider>;
}
export function runnableReplyCommand(code: string, language: string): boolean {
  return ["bash", "sh", "zsh", "shell"].includes(language.toLowerCase()) && code.trim().length > 0 && new TextEncoder().encode(code).length <= 8192 && !/[\r\n\0]/.test(code);
}
const never = () => () => {};
export function ReplyCommandActions({ code, language, line }: { code: string; language: string; line: number | undefined }) {
  const reply = useContext(ReplyContext);
  const sessionId = useTranscriptSessionId() ?? "";
  const client = useOptionalController()?.replyCommands;
  const available = useOptionalSessionState((state) => {
    const session = state.sessions.get(sessionId);
    const role = (state.presence.get(sessionId) ?? []).find((viewer) => viewer.userId === selectViewerUserId(state))?.role;
    return state.active.contextId === "local" && session?.state === "alive" && session.mode !== "pty" && role !== "observer";
  }, false);
  const sourceId = JSON.stringify([reply?.messageId, reply?.part, line]);
  const run = useSyncExternalStore(client?.subscribe ?? never, () => client?.get(sessionId, sourceId));
  const connected = useSyncExternalStore(client?.subscribe ?? never, client?.connected ?? (() => false));
  const capacity = useSyncExternalStore(client?.subscribe ?? never, client?.hasCapacity ?? (() => false));
  const [terminal, setTerminal] = useState(false);
  const tr = useT();
  if (!reply?.settled || !client || !available || !runnableReplyCommand(code, language) || line === undefined) return null;
  // A rewritten fence is a different command. Its former result must never be painted under it.
  const current = run?.command === code ? run : undefined;
  const busy = run?.uncertain === true || run?.info?.status === "running";
  const actionClass = `rounded px-2 py-1 text-xs hover:bg-muted disabled:opacity-50 ${FOCUS_RING}`;
  const status = current?.uncertain ? tr("misc.replyCommand.pending")
    : current?.info?.status === "running" ? tr("misc.replyCommand.running")
      : current?.info?.status === "stopped" ? tr("misc.replyCommand.stopped")
        : current?.info ? tr("misc.replyCommand.exited", { code: current.info.exitCode }) : "";
  return <div className="border-t border-border px-2 pb-2" data-reply-command>
    <div className="flex flex-wrap items-center gap-1 pt-1">
      <Tooltip label={tr("misc.replyCommand.runHint")}>
        <button type="button" className={actionClass} disabled={!connected || busy || !capacity} onClick={() => client.start(sessionId, sourceId, code)}>{tr(current ? "misc.replyCommand.again" : "misc.replyCommand.run")}</button>
      </Tooltip>
      {busy && current ? <button type="button" className={actionClass} disabled={!connected} onClick={() => client.stop(current.runId)}>{tr("misc.replyCommand.stop")}</button> : null}
      {current ? <button type="button" className={actionClass} onClick={() => setTerminal(true)}>{tr("misc.replyCommand.terminal")}</button> : null}
      {current?.uncertain ? <button type="button" className={actionClass} disabled={!connected} onClick={() => client.check(current.runId)}>{tr("misc.replyCommand.check")}</button> : null}
      <span role="status" className="ml-auto text-xs text-muted-foreground">{status}</span>
    </div>
    {current?.info ? <FilePathTooltip label={current.info.cwd} anchorClassName="block min-w-0"><p className="truncate px-2 text-xs text-muted-foreground">{current.info.cwd}</p></FilePathTooltip> : null}
    {!capacity ? <p role="alert" className="px-2 text-xs text-destructive">{tr("misc.replyCommand.limit")}</p> : null}
    {current?.problem ? <p role="alert" className="px-2 text-xs text-destructive">{tr(`misc.replyCommand.${current.problem}`)}</p> : null}
    {current?.error ? <p role="alert" className="px-2 text-xs text-destructive">{current.error}</p> : null}
    {current?.output ? <details className="px-2 pt-1 text-xs"><summary className={`cursor-pointer rounded ${FOCUS_RING}`}>{tr("misc.replyCommand.output")}</summary><TerminalOutput className="mt-1 min-h-16" aria-label={tr("misc.replyCommand.output")} tabIndex={0} value={plainCommandOutput(current.output)} /></details> : null}
    {current && terminal ? <Dialog open onOpenChange={setTerminal}><DialogContent className="max-w-4xl">
      <DialogTitle>{tr("misc.replyCommand.terminal")}</DialogTitle>
      <DialogDescription className="break-all font-mono">{current.command}</DialogDescription>
      <ReplyCommandTerminal client={client} run={current} />
    </DialogContent></Dialog> : null}
  </div>;
}
/** Inline output is text. OSC links and terminal escapes belong only to the emulator. */
export function plainCommandOutput(output: string): string {
  // eslint-disable-next-line no-control-regex -- OSC and CSI terminators are control bytes in terminal output.
  return output.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
const defaultSink: TerminalSinkFactory = async (host, options) => (await import("../terminal/xtermSink.js")).createXtermSink(host, options);
export function ReplyCommandTerminal({ client, run, createSink = defaultSink }: { client: ReplyCommandClient; run: CommandRun; createSink?: TerminalSinkFactory }) {
  const host = useRef<HTMLDivElement>(null);
  const sink = useRef<TerminalSink | undefined>(undefined);
  const previousOutput = useRef("");
  const output = useRef(run.output);
  output.current = run.output;
  const focus = useTerminalFocusEscape();
  const [failure, setFailure] = useState(false);
  const tr = useT();
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let live = true;
    let unsubscribe: (() => void) | undefined;
    let theme: MutationObserver | undefined;
    void createSink(element, { cols: 100, rows: 30, ...focus.sinkOptions }).then((terminal) => {
      if (!live) { terminal.dispose(); return; }
      sink.current = terminal;
      terminal.write(new TextEncoder().encode(output.current));
      previousOutput.current = output.current;
      unsubscribe = terminal.onData((data) => { if (client.get(run.sessionId, run.sourceId)?.info?.status === "running") client.input(run.runId, data); });
      theme = new MutationObserver(() => terminal.applyTheme());
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
      terminal.focus();
    }).catch(() => { if (live) setFailure(true); });
    return () => { live = false; unsubscribe?.(); theme?.disconnect(); sink.current?.dispose(); sink.current = undefined; };
  }, [client, run.runId, run.sessionId, run.sourceId, createSink, focus.sinkOptions]);
  useEffect(() => {
    if (!sink.current) return;
    const append = run.output.startsWith(previousOutput.current);
    if (!append) sink.current.reset();
    sink.current.write(new TextEncoder().encode(append ? run.output.slice(previousOutput.current.length) : run.output));
    previousOutput.current = run.output;
  }, [run.output]);
  return <div>
    <TerminalFocusHint id={focus.hintId} tabMovesFocus={focus.tabMovesFocus} />
    <div ref={host} className="h-96 overflow-auto" data-reply-command-terminal />
    {failure ? <p role="alert">{tr("misc.replyCommand.terminalFailed")}</p> : null}
  </div>;
}
