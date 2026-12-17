import { computed, effect, signal, untracked } from "nsh";
import { encodeKeystrokeChunks, ptyAction } from "../../packages/client/src/components/terminal/ptyStream";
import { PtyOutput, PtySnapshot } from "../../packages/protocol/src/pty";
import type { SessionSummary } from "./types";

type Route = SessionSummary & {origin:"relay"|"local"};
type Sink = {write:(text:string)=>void;reset:()=>void};
type Options = {
  active:()=>SessionSummary|null;
  key:()=>string;
  account:(origin:string)=>string;
  offline:(s:Route)=>string|null;
  writable:(s:Route)=>boolean;
  send:(s:Route,action:string,data:string)=>void;
};

export function agentTerminal(opts:Options) {
  const error=signal("");
  const ready=signal(false);
  const truncated=signal(false);
  const session=computed(()=>opts.active() as Route|null);
  const route=computed(()=>{
    const s=session();
    return s?.origin && !opts.offline(s)?opts.key():"";
  });
  const bound=computed(()=>session()?.mode==="pty" && session()?.state==="alive"?route():"");
  const writable=computed(()=>!!bound() && !!session() && opts.writable(session()!));
  const mounted=signal<Sink|null>(null);
  let expected:number|undefined;
  let decoder=new TextDecoder();
  const pending=signal(false);
  function finish() {pending.set(false);}
  effect(()=>{
    if (!pending()) return;
    const timer=setTimeout(()=>{
      finish();
      error.set("The machine did not confirm the switch. Return to Chat to retry.");
    },30000);
    return ()=>clearTimeout(timer);
  });
  let lastSize="";
  let size:[number,number]|undefined;

  function send(action:string,data="") {
    const s=session();
    if (!s || !route()) return false;
    try { opts.send(s,action,data); return true; }
    catch(err) { error.set(String(err)); return false; }
  }
  function fit() {
    if (!ready() || !size || !writable() || !mounted()) return;
    const next=JSON.stringify(size);
    if (next!==lastSize && send("resize",next)) lastSize=next;
  }
  effect(()=>{
    route();
    finish();
    error.set("");
  });
  effect(()=>{
    const key=bound();
    const sink=mounted();
    if (sink && !key) sink.reset();
    expected=undefined;
    lastSize="";
    ready.set(false);
    truncated.set(false);
    if (!key || !sink) return;
    finish();
    const s=untracked(()=>session()!);
    const account=untracked(()=>opts.account(s.origin));
    if (!untracked(()=>send("attach"))) return;
    return ()=>{
      // Never detach through a different relay account after a route change.
      if (account===opts.account(s.origin) && !opts.offline(s)) {
        try { opts.send(s,"detach",""); } catch { /* already disconnected */ }
      }
    };
  });
  effect(()=>{if (writable()) fit();else lastSize="";});

  function receive(origin:string,msg:Record<string,unknown>) {
    const s=session();
    if (!s || s.origin!==origin || msg.sessionId!==s.sessionId ||
        (origin==="relay" && msg.sourceMachineId!==s.machineId)) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind:string;data?:{message?:string}};
      if (event?.kind==="error" && (pending() || mounted())) {
        finish();
        error.set(event.data?.message || "The machine refused the terminal request.");
      }
      return;
    }
    const sink=mounted();
    if (!sink || !bound()) return;
    const result=msg.type==="pty.snapshot"?PtySnapshot.safeParse(msg):PtyOutput.safeParse(msg);
    if (!result.success) return;
    try {
      const action=ptyAction(expected,result.data);
      if (action.kind==="ignore") return;
      if (action.kind==="reattach") {
        expected=undefined;
        ready.set(false);
        send("attach");
        return;
      }
      if (action.kind==="reset") {
        sink.reset();
        decoder=new TextDecoder();
        lastSize=JSON.stringify([action.cols,action.rows]);
        truncated.set(action.truncated);
        error.set("");
      }
      sink.write(decoder.decode(action.bytes,{stream:true}));
      expected=action.nextSeq;
      ready.set(true);
    } catch(err) { error.set(String(err)); }
  }

  return {
    ready,truncated,error,writable,receive,pending,
    enter() {
      if (pending() || !route()) return;
      error.set("");
      if (send("enter")) pending.set(true);
    },
    mount(sink:Sink) {
      mounted.set(sink);
      return ()=>{if (mounted()===sink) {size=undefined;mounted.set(null);}};
    },
    input(text:string) {
      if (!ready() || !writable() || !mounted()) return;
      for (const data of encodeKeystrokeChunks(text)) if (!send("input",data)) break;
    },
    resize(cols:number,rows:number) {
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols<1 || rows<1) return;
      size=[Math.min(1000,cols),Math.min(1000,rows)];
      fit();
    },
  };
}
