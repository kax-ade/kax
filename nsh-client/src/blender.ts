import {blenderCustody} from "../../packages/client/src/plugins/blenderCustody";
import {blenderValue, type BlenderSaveRow} from "../../packages/client/src/plugins/blenderSaveFeed";
import type {KaxStore} from "./store";

type Model={gameId:string;path:string;version:string;thingsVersion:string|null;
  things:{id:string;file:string|null;final:boolean}[]};
type Editor=BlenderSaveRow["editor"];
export type Receipt={id:string;gameId:string;status:string;bindingActive?:boolean;inspection?:string;
  importedPath?:string;importedIntegrity?:string;sha256:string;
  report?:{editor?:Editor;saveEventId?:string;exportChatId?:string|null}};
export type SaveCard={row:BlenderSaveRow;receipt?:Receipt};
export type Review={card:SaveCard;action:"Dismiss"|"Close inspected review"|"Restore reviewed export"|
  "Review current retained document"|"Put reviewed edits back";executable?:string;thingsVersion?:string|null};

export function blenderClient(store:KaxStore,key:string){
  const [,machineId,sessionId,workspacePath,,designVersion]=JSON.parse(key);
  const identity={machineId,sessionId,workspacePath,pluginId:"kax.3d-previewer",
    contributionId:"kax.3d-previewer.editor",instanceId:"blender-saves:"+sessionId};
  const controller=new AbortController();
  const current=()=>!controller.signal.aborted && key===store.blenderTarget();
  const requests=new Map<string,{resolve:(v:unknown)=>void;reject:(e:Error)=>void;
    design:boolean;timer:ReturnType<typeof setTimeout>}>();
  const off=store.onPluginResult((origin,msg)=>{
    if(!current() || origin!=="local" || typeof msg.requestId!=="string")return;
    const job=requests.get(msg.requestId);
    const ref=msg.context as {sessionId?:string;workspacePath?:string;machineId?:string}|undefined;
    if(!job || msg.pluginId!==(job.design?"kax.game-design":identity.pluginId) ||
       msg.contributionId!==(job.design?"kax.game-design.assets":identity.contributionId) ||
       msg.instanceId!==identity.instanceId || ref?.sessionId!==sessionId || ref?.machineId!==machineId ||
       ref?.workspacePath!==workspacePath)return;
    requests.delete(msg.requestId);
    clearTimeout(job.timer);
    if(msg.type==="plugin.result")job.resolve(msg.result);
    else job.reject(Error(String(msg.message || "Blender evidence unavailable.")));
  });
  const call=(method:string,params:unknown)=>new Promise<unknown>((resolve,reject)=>{
    if(!current())return reject(Error("The original Blender chat changed."));
    const design=!method.startsWith("blender.");
    if(design && !designVersion)return reject(Error("Enable Game Design for retained Blender editing."));
    const id=store.blenderCall(key,method,params);
    const timer=setTimeout(()=>{requests.delete(id);reject(Error("Blender evidence timed out."));},125000);
    requests.set(id,{resolve,reject,design,timer});
  });
  const runtime={call:(_:typeof identity,method:string,params:unknown)=>call(method,params)};
  const custody=blenderCustody(()=>runtime,()=>!!designVersion,input=>JSON.parse(JSON.stringify(input)));
  async function history(){
    const result=blenderValue<{receipts:Receipt[]}>(await call("blender.history",{}));
    if(!Array.isArray(result?.receipts))throw Error("Blender history unavailable.");
    return result.receipts;
  }
  async function inspectModel(editor:Editor){
    const model=blenderValue<Model>(await call("model.read",{path:editor.sourcePath}));
    if(model.gameId!==editor.gameId || model.path!==editor.sourcePath || model.version!==editor.sourceVersion ||
      !model.things.some(item=>item.id===editor.thing && item.file===model.path && !item.final))
      throw Error("The original model or non-Final thing changed. Inspect the game conflict in 3D Asset Studio.");
    return model;
  }
  async function prepare(card:SaveCard,action:Review["action"]):Promise<Review>{
    if(action==="Review current retained document"){
      await inspectModel(card.row.editor);
      const {selected}=blenderValue<{selected:{executable:string;available:boolean;changed:boolean}|null}>(
        await call("blender.program.discover",{}));
      if(!selected?.available || selected.changed)throw Error("Choose and check a Blender program in 3D Asset Studio first.");
      return {card,action,executable:selected.executable};
    }
    if(action==="Put reviewed edits back"){
      const editor=card.row.editor,reviewed=card.receipt?.report?.editor;
      if(!reviewed || reviewed.gameId!==editor.gameId || reviewed.thing!==editor.thing ||
        reviewed.sourcePath!==editor.sourcePath || reviewed.sourceVersion!==editor.sourceVersion ||
        reviewed.savedVersion!==(card.row.save.reviewedVersion??card.row.save.version))
        throw Error("The reviewed model changed. Inspect retained history.");
      return {card,action,thingsVersion:(await inspectModel(editor)).thingsVersion};
    }
    return {card,action};
  }
  let exporting=false,disposed=false;
  async function perform({card,action,executable,thingsVersion}:Review){
    const {editor,save}=card.row;
    const params={id:editor.id,saveId:save.id,expectedGameId:editor.gameId};
    const result={id:save.resultId,expectedGameId:editor.gameId};
    switch(action){
      case "Dismiss":
        blenderValue(await call("blender.editor.dismissSave",params));
        break;
      case "Close inspected review":{
        const fresh=(await history()).find(row=>row.id===save.resultId);
        if(JSON.stringify(fresh)!==JSON.stringify(card.receipt))
          throw Error("The receipt changed. Inspect its current outcome before closing.");
        blenderValue(await call("blender.editor.closeSave",{...params,resultId:save.resultId,
          expectedResultStatus:fresh?.status??"missing-receipt",expectedInspection:fresh?.inspection??"missing-receipt"}));
        break;
      }
      case "Review current retained document":{
        await inspectModel(editor);
        exporting=true;
        try {
          const value=blenderValue<{id:string}>(await call("blender.editor.export",{...params,path:editor.sourcePath,
            expectedVersion:editor.sourceVersion,expectedSavedVersion:save.version,thing:editor.thing,executable}));
          return {restored:value.id};
        } finally {exporting=false;}
      }
      case "Restore reviewed export":
        blenderValue(await call("blender.restore",result));
        return {restored:save.resultId};
      case "Put reviewed edits back":{
        if((await inspectModel(editor)).thingsVersion!==thingsVersion)throw Error("Game items changed. Inspect the model again.");
        const reviewed=card.receipt!.report!.editor!;
        const review={thing:reviewed.thing,sourcePath:reviewed.sourcePath,sourceVersion:reviewed.sourceVersion,
          savedVersion:reviewed.savedVersion,resultSha256:card.receipt!.sha256};
        const signal=controller.signal;
        const reply=await custody.putBack.handler({...result,expectedThingsVersion:thingsVersion,review},identity,{
          registerCleanup(fn){
            signal.addEventListener("abort",fn,{once:true});
            return ()=>signal.removeEventListener("abort",fn);
          },
        });
        const value=blenderValue<{path:string;bound:boolean;bindError?:string}>(reply);
        return {message:value.bound?"Reviewed edits put back: "+value.path+". Inspect the receipt before closing this review.":
          "Imported asset kept at "+value.path+"; game binding needs inspection: "+value.bindError};
      }
    }
    return {};
  }
  function dispose(){
    if(disposed)return;
    disposed=true;
    controller.abort();off();
    for(const job of requests.values()){clearTimeout(job.timer);job.reject(Error("The original Blender chat changed."));}
    requests.clear();
    if(exporting){
      try{store.cancelBlenderExport(key);}catch{/* The original connection may already be gone. */}
    }
  }
  return {identity,runtime,signal:controller.signal,current,history,prepare,perform,dispose};
}
