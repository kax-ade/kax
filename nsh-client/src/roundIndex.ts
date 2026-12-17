import { computed, effect, signal, untracked } from "nsh";
import { DEFAULT_LOG_LEVEL, type LogLevel } from "../../packages/client/src/components/transcript/levels";
import { SessionRoundsResult, type SessionRoundsResultMsg as Page, type SessionRoundSummaryMsg as Round } from "../../packages/protocol/src/round-history";
import { summaryText, SUMMARY_ANSWER_LIMIT, SUMMARY_PROMPT_LIMIT } from "../../packages/client/src/components/transcript/rounds";
import { buildTranscriptDisplay, emptyTranscriptState, promptClock, reduceSessionEvent, type TranscriptDisplayItem, type TranscriptRound } from "./transcript";

type Address={key:string;machineId:string;sessionId:string;origin:"local"|"relay"};
type Frame=Round["head"];
type Read=(address:Address,round?:string,cursor?:string)=>string;
type Display=ReturnType<typeof buildTranscriptDisplay>;
type Details={loading?:boolean;error?:string;items?:TranscriptDisplayItem[]};

function text(frame?:Frame) {
  const value=(frame?.event.data as {text?:unknown}|undefined)?.text;
  return typeof value==="string"?value:"";
}

function roundPreview(row:Round,epoch:number) {
  const prompt=text(row.prompt);
  const answer=row.responses?.map(text).join("\n\n")??text(row.response);
  const id="history-"+JSON.stringify([epoch,row.id,row.revision]);
  const dot={id,label:prompt.slice(0,60),ts:row.startedAt,
    endedAt:row.complete?row.endedAt:undefined,hasError:row.outcome==="failed",
    prompt:summaryText(prompt,SUMMARY_PROMPT_LIMIT),answer:summaryText(answer,SUMMARY_ANSWER_LIMIT)};
  return {row,prompt,answer,dot,open:signal(false)};
}
export type Preview=ReturnType<typeof roundPreview>;

// Only prepend the part that precedes live replay. A timestamp alone is
// not a message identity: vendors can write multiple prompts at once.
export function olderRounds(index:Preview[],live:Display) {
  if(!index.length || !live.items.length)return index;
  const first=live.rounds[0];
  if(!first)return index;
  const opening=live.items[live.roundDisplayIndices[0]];
  const anchor=opening?.kind==="response"?opening.anchor:opening?.kind==="entry"?opening.entry:null;
  if(!anchor)return [];
  const at=Date.parse(anchor.ts);
  // Match consecutive prompts starting at the first replayed turn. Prefer
  // the longest match, then the most recent one when dates tie. A newly
  // sent "continue" beyond the index must not consume an old prompt.
  if(anchor.kind==="user"){
    let start=-1,best=0;
    const limit=Math.min(live.roundDisplayIndices.length,index.length);
    const undated=(p:Preview)=>!!(p.row.prompt?.event.data as {_historyUndated?:boolean}|undefined)?._historyUndated;
    const matches=(i:number,n:number)=>{
      const item=live.items[live.roundDisplayIndices[n]];
      if(item?.kind!=="entry" || item.entry.kind!=="user")return false;
      const {row,prompt}=index[i+n];
      if(!row.prompt || (row.prompt.ts!==item.entry.ts &&
          !(row.prompt.event.data as {_historyUndated?:boolean})?._historyUndated))return false;
      return row.truncated && prompt?item.entry.text.startsWith(prompt):item.entry.text===prompt;
    };
    // Exact prompts admit a linear prefix search, including long runs of
    // "continue" followed by a new live tail. Partial previews are wildcards:
    // matching one does not imply two live prompts match each other.
    const textOnly=index.every(undated);
    if (!index.some(p=>p.row.truncated || (!textOnly && undated(p)))) {
      const prefix=new Uint32Array(limit);
      const same=(i:number,j:number)=>{
        const a=live.items[live.roundDisplayIndices[i]],b=live.items[live.roundDisplayIndices[j]];
        return a?.kind==="entry" && a.entry.kind==="user" && b?.kind==="entry" &&
          b.entry.kind==="user" && (textOnly || a.entry.ts===b.entry.ts) && a.entry.text===b.entry.text;
      };
      for(let i=1,n=0;i<limit;i++){
        while(n && !same(i,n))n=prefix[n-1];
        if(same(i,n))n++;
        prefix[i]=n;
      }
      for(let i=0,n=0;i<index.length;i++){
        while(n && !matches(i-n,n))n=prefix[n-1];
        if(matches(i-n,n))n++;
        if(n && n>=best){start=i+1-n;best=n;}
        if(n===limit)n=prefix[n-1];
      }
    } else {
      // Mixed-date and truncated previews need individual comparisons.
      // Later ties replace earlier ones.
      for(let i=0;i+best<=index.length && i<index.length;i++){
        if(best && !matches(i,best-1))continue;
        let n=0;
        while(n<limit && i+n<index.length && matches(i,n))n++;
        if(n && n>=best){start=i;best=n;}
      }
    }
    if(start>=0)return index.slice(0,start);
  }
  if(!Number.isFinite(at))return [];
  const boundary=index.findIndex(({row})=>!(Date.parse(row.endedAt)<at));
  return boundary<0?index:index.slice(0,boundary);
}

export function withEarlierRounds(live:Display,older:Preview[]):Display {
  if(!older.length)return live;
  const items:TranscriptDisplayItem[]=[];
  const rounds:TranscriptRound[]=[];
  const roundDisplayIndices:number[]=[];
  // Historical summaries precede eventsToMessages, so include their gaps and
  // the first live prompt in the same prompt-to-prompt timeline.
  const separate=promptClock();
  for(const preview of older){
    const prompt=preview.row.prompt;
    if(prompt && separate(prompt.ts,preview.prompt)){
      items.push({kind:"time_divider",id:"td-"+preview.dot.id,at:prompt.ts});
    }
    roundDisplayIndices.push(items.length);
    for (const part of ["prompt","header","answer"] as const) {
      items.push({kind:"history",id:preview.dot.id+":"+part,part,preview});
    }
    rounds.push({...preview.dot,index:rounds.length});
  }
  let joining=true;
  let next=0;
  for(const [i,item] of live.items.entries()){
    if(item.kind==="time_divider") joining=false;
    if(joining && item.kind==="entry" && item.entry.kind==="user"){
      const boundary=separate(item.entry.ts,item.entry.text);
      if(boundary) items.push({kind:"time_divider",id:"td-"+item.entry.id,at:item.entry.ts});
      joining=boundary===undefined;
    }
    if(i===live.roundDisplayIndices[next]){
      roundDisplayIndices.push(items.length);
      next++;
    }
    items.push(item.kind==="entry" && item.roundIndex!==undefined?
      {...item,roundIndex:item.roundIndex+older.length}:item);
  }
  for(const row of live.rounds)rounds.push({...row,index:rounds.length});
  return {...live,items,rounds,roundDisplayIndices};
}

// Replies belong to a request, a machine and a specific authenticated
// transport lifetime. The daemon's historical sequence numbers are file
// offsets, never valid replay cursors for session.attach.
export function roundIndex(target:()=>Address|undefined,read:Read,level:()=>LogLevel=()=>DEFAULT_LOG_LEVEL) {
  const scope=computed(()=>target()?.key);
  const index=signal<Preview[]>([]);
  const reading=signal(false);
  const opening=signal<"loading"|"delayed"|undefined>(undefined);
  let delay:ReturnType<typeof setTimeout>|undefined;
  let retry:ReturnType<typeof setTimeout>|undefined;
  const details=signal(new Map<Preview,Details>());
  const pending=new Map<string,{finish:(page?:Page,error?:string)=>void;round?:string;key:string}>();
  let generation=0;
  function page(owner:Address,round?:string,cursor?:string) {
    return new Promise<Page>((resolve,reject)=>{
      const id=read(owner,round,cursor);
      const timer=setTimeout(()=>pending.get(id)?.finish(undefined,"History request timed out."),30000);
      pending.set(id,{round,key:owner.key,finish:(value,error)=>{
        clearTimeout(timer);
        pending.delete(id);
        if(value && !error)resolve(value);
        else reject(Error(error??"History request cancelled."));
      }});
    });
  }
  function receive(origin:string,msg:Record<string,unknown>) {
    const owner=target();
    const request=pending.get(String(msg.requestId));
    if(!owner || !request || owner.key!==request.key || origin!==owner.origin || msg.machineId!==owner.machineId ||
        (origin==="relay" && msg.sourceMachineId!==owner.machineId) ||
        msg.sessionId!==owner.sessionId || msg.roundId!==request.round)return;
    const parsed=SessionRoundsResult.safeParse(msg);
    if(!parsed.success)request.finish(undefined,"Invalid history reply.");
    else request.finish(parsed.data,parsed.data.error);
  }
  async function load(owner:Address,epoch:number) {
    const pages:Preview[][]=[];
    const cursors=new Set<string>(["recent:"]);
    let cursor:string|undefined="recent:";
    let count=0;
    let backwards=true;
    for(;;){
      if(epoch!==generation || target()?.key!==owner.key)return;
      const result:Page=await page(owner,undefined,cursor).catch(error=>{
        if(cursor==="recent:" && /invalid round index cursor/i.test(String(error)) &&
            epoch===generation && target()?.key===owner.key){
          backwards=false;
          return page(owner);
        }
        throw error;
      });
      if(epoch!==generation || target()?.key!==owner.key)return;
      count+=result.rounds.length;
      if(count>100000)return;
      if(new Set(result.rounds.map(row=>row.id)).size!==result.rounds.length)return;
      pages.push(result.rounds.map(row=>roundPreview(row,epoch)));
      if(!result.hasMore)break;
      if(!result.cursor || result.cursor===cursor || cursors.has(result.cursor) || !result.rounds.length)return;
      if(pages.length===1){
        backwards=result.cursor.startsWith("recent:");
        if(backwards)index.set(pages[0]);
      }
      cursor=result.cursor;
      cursors.add(cursor);
    }
    const rows=(backwards?pages.reverse():pages).flat();
    if(new Set(rows.map(p=>p.row.id)).size===rows.length)index.set(rows);
  }
  async function expand(preview:Preview) {
    const owner=target();
    const epoch=generation;
    const current=()=>epoch===generation && owner && owner.key===target()?.key && index().includes(preview);
    const set=(value:Details)=>details.update(prev=>new Map(prev).set(preview,value));
    if(!owner || !current() || details().get(preview)?.loading || details().get(preview)?.items)return;
    set({loading:true});
    try {
      let cursor:string|undefined="forward:";
      const cursors=new Set<string|undefined>();
      const events=new Map<number,Frame>();
      for(;;) {
        if(cursors.has(cursor))throw Error("Round detail cursor did not advance.");
        cursors.add(cursor);
        if(cursors.size>512)throw Error("Round exceeds the history limit.");
        const result:Page=await page(owner,preview.row.id,cursor).catch(error=>{
          if(cursor==="forward:" && current() && /invalid round detail cursor/i.test(String(error))){
            return page(owner,preview.row.id);
          }
          throw error;
        });
        if(!current())return;
        for(const event of result.events)events.set(event.seq,event);
        if(events.size>10000)throw Error("Round exceeds the history limit.");
        if(!result.hasMore)break;
        if(!result.cursor)throw Error("Incomplete round details.");
        cursor=result.cursor;
      }
      let state=emptyTranscriptState();
      // Never merge these records into the live transcript. In particular
      // a historical permission request must never become actionable.
      for(const frame of [...events.values()].sort((a,b)=>a.seq-b.seq)) {
        state=reduceSessionEvent(state,{...frame,type:"session.event",sessionId:owner.sessionId,
          event:{kind:frame.event.kind,data:frame.event.data as Record<string,unknown>}});
      }
      // Project the downloaded round again when the display preference changes.
      // No new history read, and no live command handlers for historical data.
      const rows=computed(()=>buildTranscriptDisplay(state,undefined,null,undefined,level()).items);
      set({get items(){return rows();}});
    } catch(err) {
      if(!current())return;
      if(/round index changed|round is no longer in this session/i.test(String(err))){
        cancel();
        start(owner,false);
      }else set({error:err instanceof Error?err.message:String(err)});
    }
  }
  function cancel(){
    generation++;
    clearTimeout(delay);
    clearTimeout(retry);
    opening.set(undefined);
    for(const request of pending.values())request.finish();
  }
  function start(owner:Address|undefined,restart=true,backoff=1000){
    const epoch=++generation;
    index.set([]);
    details.set(new Map());
    reading.set(!!owner);
    if(!owner)return;
    opening.set("loading");
    delay=setTimeout(()=>{
      if(epoch===generation && target()?.key===owner.key)opening.set("delayed");
    },1500);
    void load(owner,epoch).then(()=>{
      if(epoch===generation)opening.set(undefined);
    }).catch(error=>{
      // Rewind invalidated a page boundary. Retry once with fresh offsets;
      // engines with no index support still have their normal live replay.
      if(restart && epoch===generation && target()?.key===owner.key && /round index changed/i.test(String(error))){
        cancel();
        start(owner,false);
      } else if(epoch===generation && target()?.key===owner.key){
        // Do not replace an already usable first page when a backfill fails.
        const problem=String(error);
        if(index().length || /unsupported|unknown command/i.test(problem)){
          opening.set(undefined);
          return;
        }
        opening.set("delayed");
        if(/connection|disconnect|timed out|timeout/i.test(problem)){
          retry=setTimeout(()=>{
            if(epoch===generation && target()?.key===owner.key)
              start(owner,false,Math.min(backoff*2,30000));
          },backoff);
        }
      }
    }).finally(()=>{
      // A stale request must not clear a replacement read after rewind or navigation.
      if (epoch===generation) {clearTimeout(delay);reading.set(false);}
    });
  }
  effect(()=>{
    scope();
    untracked(()=>start(target()));
    return ()=>{cancel();reading.set(false);};
  });
  function reload(){
    cancel();
    start(target());
  }
  return {index,reading,opening,receive,details,expand,reload};
}
