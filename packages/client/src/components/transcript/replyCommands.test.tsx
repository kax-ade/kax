import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { ReplyCommandClient } from "../../replyCommands/client.js";
import { commandTestEngine } from "../../replyCommands/testEngine.js";
import { MarkdownContent } from "../markdown/Markdown.js";
import { TranscriptSessionProvider } from "./transcriptSession.js";
import { ReplyCommandProvider, plainCommandOutput, runnableReplyCommand } from "./replyCommands.js";
const clients: ReplyCommandClient[] = [];
afterEach(() => { for (const c of clients.splice(0)) c.dispose(); });
function fixture({ settled = true, text = "```sh\nprintf hello\n```", context = "local", mode = "sdk", reply = true, pathStyle = "posix" } = {}) {
  const wire = commandTestEngine(); const client = new ReplyCommandClient(wire.engine); clients.push(client);
  const store = createSessionStore();
  store.getState().applyEvent({type:"session.lifecycle",sessionId:"s",change:"created",summary:{sessionId:"s",machineId:"local",vendor:"claude",cwd:"/repo",name:"Test",status:"running",startedAt:"2026-11-06T00:00:00Z",lastSeq:0,state:"alive",mode:mode as "sdk"}});
  store.getState().setMachines([{machineId:"local",name:"Local",online:true,pathStyle} as never]);
  if (context !== "local") store.getState().setActiveScope({contextId: context});
  const markdown = <MarkdownContent text={text} />;
  const view = render(<AppProvider value={{store,controller:{replyCommands:client} as Controller}}><TranscriptSessionProvider sessionId="s">{reply ? <ReplyCommandProvider messageId="m" part={0} settled={settled}>{markdown}</ReplyCommandProvider> : markdown}</TranscriptSessionProvider></AppProvider>);
  return { ...wire, client, ...view };
}
describe("reply fence commands", () => {
  it("requires a completed assistant reply, a local live SDK session and one shell line", () => {
    const r = fixture(); expect((screen.getByRole("button",{name:"Run"}) as HTMLButtonElement).disabled).toBe(false); expect(r.sent).toEqual([]);
    expect(runnableReplyCommand("echo one\necho two", "sh")).toBe(false);
    expect(runnableReplyCommand("echo one", "typescript")).toBe(false);
  });
  it("offers Windows execution explicitly and keeps the exact command text", () => {
    const r = fixture({pathStyle:"windows",text:"```shell\necho 'Windows & 雪'\n```"});
    expect(r.sent).toEqual([]);
    fireEvent.click(screen.getByRole("button",{name:"Run"}));
    expect(r.sent[0]).toMatchObject({type:"reply.command.run",sessionId:"s",command:"echo 'Windows & 雪'"});
  });
  it.each([{settled:false},{reply:false},{context:"remote"},{mode:"pty"},{text:"```sh\necho one\necho two\n```"},{text:"```js\nalert(1)\n```"}])("hides execution in unsupported contexts: %j", (options) => {
    const r = fixture(options); expect(screen.queryByRole("button",{name:"Run"})).toBeNull(); expect(r.sent).toEqual([]);
  });
  it("starts on click, shows streamed output folded, and stops the same run", async () => {
    const r = fixture(); fireEvent.click(screen.getByRole("button",{name:"Run"}));
    const command = r.sent[0]; expect(command?.type).toBe("reply.command.run"); if (command?.type !== "reply.command.run") throw new Error("missing run");
    act(() => { r.fire({type:"reply.command.state",run:{...command,terminalId:"t",cwd:"/repo",status:"running"}}); r.fire({type:"shell.output",terminalId:"t",dataB64:btoa("hello\r\n")} as never); });
    await waitFor(() => expect(screen.getByText("Command output")).not.toBeNull());
    expect(r.container.querySelector("details")?.open).toBe(false);
    expect(r.container.querySelector("[data-reply-command-terminal]")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Stop"})); expect(r.sent.at(-1)).toEqual({type:"reply.command.stop",runId:command.runId});
  });
  it("renders command output as inert plain text", () => {
    expect(plainCommandOutput("\x1b[31m<script>evil</script>\x1b[0m\r\n")).toBe("<script>evil</script>\n");
  });
});
