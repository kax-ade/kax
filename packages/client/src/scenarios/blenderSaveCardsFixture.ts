/** Frontend-only service double. Native save custody and official Blender are checked separately. */
import { requirePluginHostRuntime, setPluginHostRuntime } from '../plugins/hostRuntime.js';
import { registerBlenderToolsBridge } from '../plugins/blenderToolsBridge.js';
import { buildCubeGlb } from './threeDPreviewerFixture.js';
import type { BlenderSaveRow } from '../plugins/blenderSaveFeed.js';

export function installBlenderSaveCardsFixture() {
  const base = requirePluginHostRuntime(), bytes = buildCubeGlb();
  const digest = crypto.subtle.digest('SHA-256', bytes.slice().buffer).then(buffer => [...new Uint8Array(buffer)].map(value => value.toString(16).padStart(2, '0')).join(''));
  const editor = { id:'66666666-6666-4666-8666-666666666666',gameId:'fixture-game',thing:'hero',sourcePath:'assets/models/crate.glb',sourceVersion:'a'.repeat(64),savedVersion:'c'.repeat(64),revision:3,chatId:'session-editor' };
  const rows:BlenderSaveRow[] = [1,2,3].map((revision,index) => ({editor,save:{id:`88888888-8888-4888-8888-${String(revision).padStart(12,'0')}`,revision,version:(index===2?'c':'b').repeat(64),at:1794192000+index*60,status:index===2?'waiting':'superseded'},available:true}));
  const resultId='77777777-7777-4777-8777-777777777777';
  let receipt:Record<string,unknown>|undefined, generation=0;
  const calls:{method:string;params:unknown;sessionId?:string}[]=[];
  Object.assign(window,{__cadreBlenderSaveCalls:calls,__cadreBlenderSaveSends:0});
  registerBlenderToolsBridge();
  const ok=(value:unknown)=>({ok:true,value});
  setPluginHostRuntime({ ...base,
    sendInput(){ Object.assign(window,{__cadreBlenderSaveSends:Number((window as unknown as {__cadreBlenderSaveSends:number}).__cadreBlenderSaveSends)+1});return false; },
    async call(identity,method,raw){
      if(!method.startsWith('blender.')&&!['model.read','model.replace','catalogue.import.begin','catalogue.import.chunk','catalogue.import.finish','catalogue.import.discard'].includes(method))return base.call(identity,method,raw);
      if(identity.sessionId!=='session-editor'||identity.machineId!=='machine-studio')throw new Error('Fixture requires its exact original chat and machine.');
      const params=raw as Record<string,unknown>;
      calls.push({method,params,sessionId:identity.sessionId});
      const sha256=await digest;
      if(method==='blender.editor.saves')return ok({generation:String(generation).padStart(64,'0'),offset:0,rows,next:null,total:rows.length,older:2});
      if(method==='blender.history'){if(receipt)receipt.inspection=`fixture-${generation}`;return ok({receipts:receipt?[structuredClone(receipt)]:[]});}
      if(method==='model.read')return ok({gameId:editor.gameId,path:editor.sourcePath,version:editor.sourceVersion,thingsVersion:'d'.repeat(64),things:[{id:editor.thing,file:editor.sourcePath,final:false}]});
      if(method==='blender.program.discover')return ok({selected:{executable:'/Applications/Blender.app/Contents/MacOS/Blender',available:true,changed:false}});
      if(method==='blender.editor.dismissSave'){const row=rows.find(row=>row.save.id===params.saveId);if(!row||row.save.status!=='waiting')throw new Error('Save is no longer waiting.');row.save.status='dismissed';generation++;return ok({dismissed:true});}
      if(method==='blender.editor.export'){
        const row=rows.find(row=>row.save.id===params.saveId);if(!row||row.save.status!=='waiting'||params.expectedSavedVersion!==editor.savedVersion)throw new Error('Review changed.');
        row.save.status='reviewed';row.save.resultId=resultId;row.save.reviewedVersion=editor.savedVersion;generation++;
        receipt={id:resultId,status:'ready',gameId:editor.gameId,sourceVersion:editor.sourceVersion,sha256,size:bytes.length,options:{operation:'editor-export'},report:{editor:{...editor},exportChatId:identity.sessionId,saveEventId:row.save.id,before:{triangles:12},after:{triangles:12},notice:'Frontend service double; native evidence is tested separately.'}};
        return ok(receipt);
      }
      if(method==='blender.bindIntent')return ok({id:'fixture-binding-intent',settlementToken:'fixture-binding-token'});
      if(method==='blender.restore')return ok(receipt);
      if(method==='blender.page'){const offset=Number(params.offset),end=Math.min(offset+24576,bytes.length);return ok({offset,size:bytes.length,sha256,base64:btoa(String.fromCharCode(...bytes.subarray(offset,end))),next:end<bytes.length?end:null});}
      if(method==='blender.importing')return ok({attemptId:'fixture-import-attempt'});
      if(method==='catalogue.import.begin')return ok({id:'fixture-upload'});
      if(method==='catalogue.import.finish')return ok({path:'assets/imported/models/blender-fixture.glb',version:sha256});
      if(method==='blender.imported'){if(receipt){receipt.status='imported';receipt.importedPath=params.path;receipt.importedIntegrity='verified';}generation++;return ok({imported:true});}
      if(method==='model.replace'){if(receipt)(receipt.report as Record<string,unknown>).bindingOutcome={status:'applied',historyId:'fixture-model-replacement',evidence:'frontend-service-double'};generation++;return ok({id:'fixture-model-replacement',path:'assets/imported/models/blender-fixture.glb',version:sha256});}
      if(method==='blender.editor.closeSave'){const row=rows.find(row=>row.save.id===params.saveId&&row.save.resultId===params.resultId);if(!row||!receipt||params.expectedResultStatus!==receipt.status||params.expectedInspection!==receipt.inspection)throw new Error('Inspect exact export and current outcome.');row.save.status='completed';row.save.closedResultStatus=String(receipt.status);generation++;return ok({closed:true,resultStatus:receipt.status});}
      return ok({});
    },
  });
}
