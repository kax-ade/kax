import type { ReplyCommandInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { SessionState } from "../store/store.js";
import type { StoreApi } from "zustand/vanilla";
import type { Controller } from "../store/controller.js";
import { ReplyCommandClient } from "../replyCommands/client.js";
import { commandTestEngine } from "../replyCommands/testEngine.js";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { ReplyCommandProvider } from "../components/transcript/replyCommands.js";
import { TranscriptSessionProvider } from "../components/transcript/transcriptSession.js";

/** Scripted wire only: the real shell process is exercised by the daemon's PTY tests. */
export function replyCommandScenario(store: StoreApi<SessionState>, baseController: Controller) {
  const windows = new URLSearchParams(location.search).get("windows") === "1";
  const cwd = windows ? "C:\\Work\\Cadre" : "/workspace/cadre";
  if (windows) store.getState().setMachines([{machineId:"local",name:"Windows command host",online:true,pathStyle:"windows",lastSeenAt:"2026-11-09T00:00:00Z",capabilities:["claude"]}]);
  store.getState().applyEvent({type:"session.lifecycle",sessionId:"s",change:"created",summary:{sessionId:"s",machineId:"local",vendor:"claude",cwd,name:"Reply commands",status:"running",startedAt:"2026-11-06T00:00:00Z",lastSeq:0,state:"alive",mode:"sdk"}});
  const wire = commandTestEngine();
  const originalSend = wire.engine.send.bind(wire.engine);
  const runs = new Map<string, { info: ReplyCommandInfo; output: string }>();
  const publish = (run: { info: ReplyCommandInfo; output: string }) => {
    wire.fire({type:"reply.command.state",run:run.info});
    wire.fire({type:"shell.snapshot",terminalId:run.info.terminalId,dataB64:btoa(run.output),cols:100,rows:30} as never);
  };
  wire.engine.send = (command) => {
    originalSend(command);
    queueMicrotask(() => {
      if (command.type === "reply.command.run") {
        const interactive = command.command.startsWith("read");
        const run = {info:{...command,cwd,terminalId:command.runId,status:interactive ? "running" as const : "exited" as const,...(interactive ? {} : {exitCode:0})},output:interactive ? "Name: " : "Hello from Cadre\r\n"};
        runs.set(command.runId, run); publish(run);
      } else if (command.type === "reply.command.stop") {
        const run = runs.get(command.runId); if (run) { run.info = {...run.info,status:"stopped",exitCode:137}; publish(run); }
      } else if (command.type === "reply.command.input") {
        const run = runs.get(command.runId);
        if (run?.info.status === "running") {
          const input = atob(command.dataB64); run.output += input;
          if (/[\r\n]/.test(input)) { run.output += "\r\nHello, terminal!\r\n"; run.info = {...run.info,status:"exited",exitCode:0}; }
          publish(run);
        }
      } else if (command.type === "reply.command.attach") { const run = runs.get(command.runId); if (run) publish(run); }
    });
    return true;
  };
  const client = new ReplyCommandClient(wire.engine);
  const controller = {...baseController,replyCommands:client};
  return <AppProvider value={{store,controller}}><TranscriptSessionProvider sessionId="s">
    <main className="mx-auto max-w-3xl p-6" data-reply-command-scenario>
      <h1 className="text-xl font-semibold">Run a command from a reply</h1>
      <ReplyCommandProvider messageId="reply" part={0} settled>
        <MarkdownContent text={"Run this command in the session folder:\n\n```sh\nprintf 'Hello from Cadre\\n'\n```\n\nOr open the terminal to answer this command:\n\n```sh\nread name; printf 'Hello, %s\\n' \"$name\"\n```"} />
      </ReplyCommandProvider>
      <ReplyCommandProvider messageId="streaming" part={0} settled={false}>
        <MarkdownContent text={"This reply is still streaming:\n\n```sh\nprintf 'wait for the reply to finish'\n```"} />
      </ReplyCommandProvider>
    </main>
  </TranscriptSessionProvider></AppProvider>;
}
