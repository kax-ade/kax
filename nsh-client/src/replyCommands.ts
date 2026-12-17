import { effect, signal, untracked } from "nsh";
import type { KaxClient } from "kax-native";
import { ReplyCommandClient } from "../../packages/client/src/replyCommands/client";
import { ReplyCommandState, ReplyCommandError } from "../../packages/protocol/src/reply-command";
import type { DaemonEventMsg } from "../../packages/protocol/src/events";
import type { ConnectionState } from "./types";

// Run identity and recovery live above virtualized rows. Only the local
// transport can initiate a command or supply a reply terminal's output.
export function replyCommands(local:KaxClient,status:()=>ConnectionState,endpoint:()=>string) {
  let handle:((event:DaemonEventMsg)=>void)|undefined;
  let notify:((s:string)=>void)|undefined;
  const revision=signal(0);
  const client=new ReplyCommandClient({
    status,
    send(command){
      if(status()!=="connected") return false;
      try {local.replyCommand(JSON.stringify(command));return true;}
      catch {return false;}
    },
    onEvent(listener){handle=listener;return ()=>{handle=undefined;};},
    onStatusChange(listener){notify=listener;return ()=>{notify=undefined;};},
  },()=>local.recoveryId());
  client.subscribe(()=>revision.update(n=>n+1));
  let previous=untracked(endpoint);
  let last=untracked(status);
  effect(()=>{
    const next=endpoint();
    const state=status();
    untracked(()=>{
      if(previous!==next) client.reset();
      previous=next;
      if(state!==last) notify?.(state);
      last=state;
    });
  });
  function receive(msg:Record<string,unknown>) {
    if (msg.type==="reply.command.state" || msg.type==="reply.command.error") {
      const result=msg.type==="reply.command.state"?ReplyCommandState.safeParse(msg):ReplyCommandError.safeParse(msg);
      if(result.success) handle?.(result.data);
    } else if ((msg.type==="shell.output" || msg.type==="shell.snapshot") &&
      typeof msg.terminalId==="string" && msg.terminalId.startsWith("reply-") && typeof msg.dataB64==="string") {
      client.terminalData(msg.terminalId,msg.dataB64,msg.type==="shell.snapshot");
    }
  }
  return {client,receive,revision};
}
