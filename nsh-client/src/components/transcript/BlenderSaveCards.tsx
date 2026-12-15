import { effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { isBlenderEvidenceUnsupported, readBlenderSaveFeed } from "../../../../packages/client/src/plugins/blenderSaveFeed";
import type { KaxStore } from "../../store";

import {blenderClient,type SaveCard as Card,type Review} from "../../blender";
const muted="text-xs text-muted-foreground";
const body="text-xs text-foreground";
const button="self-start px-2 py-1 rounded border border-border hover:bg-accent disabled:opacity-40";

export function BlenderSaveCards(props:{store:KaxStore}) {
  const store=props.store;
  const cards=signal<Card[]>([]),older=signal(0),visible=signal(40);
  const problem=signal(""),notice=signal(""),busy=signal(false);
  const ask=signal<Review|null>(null);
  const inspected=signal(new Set<string>()),seen=signal(new Set<string>()),restored=signal(new Set<string>());
  const details=signal(new Set<string>()),reports=signal(new Set<string>());
  function toggle(set:Set<string>,key:string){
    const next=new Set(set);
    if(!next.delete(key))next.add(key);
    return next;
  }
  let prepare:(card:Card,action:Review["action"])=>void=()=>{};
  let execute:(review:Review)=>void=()=>{};
  const fingerprint=(item:Card)=>JSON.stringify([item.row.save.id,item.receipt]);
  const canClose=(item:Card)=>!item.receipt?.bindingActive &&
    !["running","importing"].includes(item.receipt?.status??"") && inspected().has(fingerprint(item));
  effect(()=>{
    const key=store.blenderTarget();
    cards.set([]);older.set(0);visible.set(40);problem.set("");notice.set("");busy.set(false);ask.set(null);
    inspected.set(new Set());seen.set(new Set());restored.set(new Set());
    details.set(new Set());reports.set(new Set());
    if(!key)return;
    const client=blenderClient(store,key);
    const {current,signal:abort,identity,runtime}=client;
    let loading=false,acting=false,revision=0;
    async function refresh(){
      if(loading || acting || !current())return;
      loading=true;
      const request=revision;
      try {
        const feed=await readBlenderSaveFeed(runtime,identity,abort);
        const receipts=await client.history();
        if(!current() || request!==revision)return;
        const next=feed.rows.map(row=>{
          const receipt=receipts.find(r=>r.id===row.save.resultId);
          const report=receipt?.report;
          if(receipt && (receipt.gameId!==row.editor.gameId || report?.editor?.id!==row.editor.id ||
             report.saveEventId!==row.save.id || report.exportChatId!==identity.sessionId ||
             (report.editor.chatId!=null && report.editor.chatId!==identity.sessionId)))
            throw Error("Blender receipt does not belong to this save.");
          return {row,receipt};
        });
        if(JSON.stringify(cards())!==JSON.stringify(next)){
          const pending=ask();
          if(pending){
            const same=next.find(card=>card.row.save.id===pending.card.row.save.id);
            if(same && JSON.stringify(same)===JSON.stringify(pending.card))ask.set({...pending,card:same});
            else {ask.set(null);notice.set("The save changed. Inspect it again.");}
          }
          const kept=new Set(next.map(fingerprint));
          for(const checked of [inspected,seen,reports])checked.update(old=>new Set([...old].filter(value=>kept.has(value))));
          cards.set(next);
        }
        older.set(feed.older);
        problem.set("");
      }catch(e){
        if(!current() || request!==revision)return;
        ask.set(null);
        if(isBlenderEvidenceUnsupported(e)){
          cards.set([]);problem.set("");notice.set("");clearInterval(timer);client.dispose();
        }else problem.set(e instanceof Error?e.message:"Blender evidence unavailable.");
      }finally{
        loading=false;
        if(current() && !acting && request!==revision)void refresh();
      }
    }
    async function act(run:()=>Promise<void>){
      if(acting || !current() || problem())return;
      acting=true;busy.set(true);revision++;notice.set("");
      try{await run();}
      catch(e){if(current())notice.set(e instanceof Error?e.message:"Blender action failed.");}
      finally{acting=false;if(current()){busy.set(false);if(!ask())void refresh();}}
    }
    prepare=(card,action)=>act(async()=>{
      if(!cards().includes(card) || ask())return;
      const review=await client.prepare(card,action);
      if(current())ask.set(review);
    });
    execute=review=>void act(async()=>{
      if(ask()!==review)return;
      ask.set(null);
      if(!cards().includes(review.card))throw Error("The save changed. Inspect it again.");
      if(review.action==="Close inspected review" && !canClose(review.card))return;
      const result=await client.perform(review);
      if(!current())return;
      if(result.restored)restored.update(old=>new Set([...old,result.restored!]));
      if(result.message)notice.set(result.message);
    });
    const timer=setInterval(refresh,2500);
    void untracked(refresh);
    return ()=>{clearInterval(timer);client.dispose();};
  });
  const disabled=()=>busy() || !!problem();
  return <View>{cards().length || problem() || notice()?<View class="gap-2 p-3 w-full max-w-[800px] self-center">
    <Text class={muted}>{"Local Blender save evidence · "+cards().length+" retained"+(older()?" · "+older()+" older observations no longer retained":"")}</Text>
    {cards().slice(-visible()).map(item=>{
      const {editor,save,available,snapshotAvailable}=item.row;
      const receipt=item.receipt;
      const mark=fingerprint(item);
      return <View class="p-3 gap-2 border border-border rounded-lg bg-muted/20">
        <Text class="text-sm font-semibold text-foreground">{editor.thing+" · Blender save "+save.revision}</Text>
        <Text class={muted}>{new Date(save.at*1000).toLocaleString()+" · "+editor.sourcePath+" · "+
          (save.status==="completed"?"review closed ("+save.closedResultStatus+")":save.status)}</Text>
        <Button class={button} testID={"digest-"+save.id} onPress={()=>details.update(old=>toggle(old,save.id))}>
          <Text class={body}>Save and current document digests</Text></Button>
        {details().has(save.id)?<Text class={muted}>{"Observed save "+save.revision+": "+save.version+"\nCurrent retained revision "+
          editor.revision+": "+editor.savedVersion+(save.reviewedVersion?"\nDocument captured for this review: "+save.reviewedVersion:"")}</Text>:null}
        {!available?<Text class={body}>Retained document unavailable. Inspect editor recovery in 3D Asset Studio.</Text>:null}
        {snapshotAvailable===false?<Text class={body}>This older save has no retained Blender snapshot.</Text>:null}
        {save.status==="waiting"?<View class="flex-row flex-wrap gap-2">
          <Button class={button} testID="review-document" disabled={disabled() || !available || (snapshotAvailable===false && save.version!==editor.savedVersion)} onPress={()=>prepare(item,"Review current retained document")}>
            <Text class={body}>Review current retained document</Text></Button>
          <Button testID={"dismiss-save-"+save.id} class={button} disabled={disabled()} onPress={()=>prepare(item,"Dismiss")}>
          <Text class={body}>Not now</Text></Button></View>:null}
        {save.resultId?<Text class={body}>{"Export "+save.resultId+" · "+(receipt?.status??"receipt unavailable")+
          (receipt?.importedPath?" · imported asset "+receipt.importedPath+" ("+receipt.importedIntegrity+")":"")}</Text>:null}
        {receipt?<View class="gap-2">
          <Button class={button} testID={"report-"+save.id} onPress={()=>{
            reports.update(old=>toggle(old,mark));
            if(reports().has(mark))seen.update(old=>new Set([...old,mark]));
          }}><Text class={body}>Inspect export and recovery report</Text></Button>
          {reports().has(mark)?<Scroll class="max-h-48"><Text class={muted}>{JSON.stringify(receipt.report,null,2)}</Text></Scroll>:null}
          {receipt.status==="ready" && save.status!=="completed"?
            restored().has(receipt.id)?
              <Button testID="put-back" class={button} disabled={disabled() || !seen().has(mark)} onPress={()=>prepare(item,"Put reviewed edits back")}>
                <Text class={body}>Put reviewed edits back</Text></Button>:
              <Button class={button} disabled={disabled()} onPress={()=>prepare(item,"Restore reviewed export")}>
                <Text class={body}>Restore reviewed export</Text></Button>:null}
        </View>:null}
        {save.resultId && ["reviewing","reviewed"].includes(save.status)?<View class="gap-2">
            <Button testID="inspected-save" class={button} onPress={()=>inspected.update(old=>toggle(old,mark))}>
              <Text class={body}>{(inspected().has(mark)?"☑ ":"☐ ")+"I inspected this export/import receipt and any possible game binding."}</Text></Button>
            <Button testID="close-save" class={button} disabled={disabled() || !canClose(item)} onPress={()=>prepare(item,"Close inspected review")}>
              <Text class={body}>Close inspected review</Text></Button>
        </View>:null}
      </View>;
    })}
    {cards().length>visible()?<Button class={button} onPress={()=>visible.update(n=>n+40)}><Text class={body}>Show 40 earlier saves</Text></Button>:null}
    {problem()?<Text class="text-xs text-destructive" role="alert">{problem()}</Text>:null}
    {notice()?<Text class="text-xs text-destructive" role="alert">{notice()}</Text>:null}
  </View>:null}
  {(() => {
    const review=ask();
    if(!review)return null;
    const item=review.card;
    return <Dialog open accessibilityLabel="3D Asset Studio wants to act" backdropClass="bg-black/50"
      class="m-auto w-[480px] max-w-[95%] bg-background border border-border rounded-xl p-5 gap-3"
      onOpenChange={e=>{if(!e.open)ask.set(null);}}>
      <Text class="font-medium text-base text-foreground">3D Asset Studio wants to act</Text>
      <Text class={muted}>{"kax.3d-previewer · "+store.activeSession()?.machineId+" · "+store.activeSession()?.sessionId}</Text>
      <Text class={body}>{review.action+" · Blender save "+
        item.row.save.revision+" · "+item.row.editor.thing+" · "+item.row.editor.sourcePath}</Text>
      {review.executable?<Text class={body}>{"Export using "+review.executable}</Text>:null}
      {review.action==="Put reviewed edits back"?<Text class={body}>{"Import this reviewed asset and replace the game model in Game Design (kax.game-design).\nSHA-256 "+item.receipt!.sha256}</Text>:null}
      <View class="flex-row gap-2 justify-end">
        <Button class={button} onPress={()=>ask.set(null)}><Text class={body}>Don't allow</Text></Button>
        <Button testID="allow-save-action" class={button} onPress={()=>execute(review)}><Text class={body}>Allow once</Text></Button>
      </View>
    </Dialog>;
  })()}</View>;
}
