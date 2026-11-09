import {registerToolboxShelvesBridge} from '../plugins/toolboxShelvesBridge.js';
import {IndexedLibraryRepository,type LibraryRepository} from '../plugins/gameLibraryStore.js';
import type {StoreApi} from 'zustand/vanilla';
import type {SessionState} from '../store/store.js';
import type {Controller} from '../store/controller.js';
import {bundledPluginRuntime} from '../plugins/bundled/host.js';
import {registerGameCatalogueBridge} from '../plugins/gameCatalogueBridge.js';
import {requirePluginHostRuntime,setPluginHostRuntime} from '../plugins/hostRuntime.js';
type Draft={id:string;operation:string;prompt:string;input:string;inputVersion:string|null;placement:string;thingId:string;thingsVersion:string|null;retryOf:string|null;createdAt:number;parameters?:Record<string,unknown>;inputAssetId?:string;sourceAssetId?:string;sourceJobId?:string;references?:unknown};
type Snapshot={id:string;name:string;kind:string;source:string;path:string;fingerprint:string;size:number;placement:string;parent:string|null;requestId:string|null;snapshot:string;sourceState:string};
type State={requests:Draft[];results:Snapshot[];version:string|null;thingsVersion:string;providerJobs?:Record<string,{id:string;requestId?:string;projectId?:string;model?:string;operation:string;prompt:string;status:string}>;allowance?:number;imports:{path:string;thingId?:string;id:string}[]};
declare global{interface Window{__toolboxFixture?:State&{changeThings:()=>void;generations:number}}}
/** Product frame and host bridge, with an explicit deterministic stand-in for daemon file methods. */
export function installToolboxFixture(store:StoreApi<SessionState>,controller:Controller){
 const catalogue=bundledPluginRuntime({store,controller}).catalogue!;
 registerGameCatalogueBridge({...catalogue,shelves:undefined});
 const repository=new IndexedLibraryRepository();
 const shelfRepository:LibraryRepository={
  async read(scope){
   let doc=await repository.read(scope);
   if(!doc.library.games.length){const root=[...store.getState().projects.values()][0]!.path;
    doc=await repository.update(scope,doc.library.revision,doc=>{doc.library.games=[
     {id:'garden',path:root,title:'Rain garden',engine:'godot',pinned:false,unlisted:false},
     {id:'moon',path:`${root}/moon`,title:'Moon workshop',engine:'web',pinned:false,unlisted:false},
     {id:'broken',path:`${root}/broken`,title:'Unavailable prototype',engine:'web',pinned:false,unlisted:false},
     {id:'hidden',path:`${root}/hidden`,title:'Unlisted game',engine:'web',pinned:false,unlisted:true},
    ];});
   }
   return doc;
  },update:(...args)=>repository.update(...args),
 };
 registerToolboxShelvesBridge(catalogue.shelves!,shelfRepository);
 const previous=requirePluginHostRuntime(),key='cadre-toolbox-scenario',hash='a'.repeat(64),id=()=>crypto.randomUUID();
 const state:State=JSON.parse(sessionStorage.getItem(key)??'null')??{requests:[],results:[],version:null,thingsVersion:hash,imports:[]};
 const save=()=>sessionStorage.setItem(key,JSON.stringify(state));
 window.__toolboxFixture=Object.assign(Object.create(state) as State,{changeThings(){state.thingsVersion='b'.repeat(64);save();},generations:0});
 const scope=(p:Record<string,unknown>,gameId='garden')=>{if(p.expectedGameId!==gameId)throw new Error('The game identity changed.');};
 const response=(value:unknown)=>({ok:true,value});
 const origin=(root:string|undefined)=>{if(!root)throw new Error('Missing scenario workspace.');return {root,custody:{game:'',workspace:root,workspaceIdentity:{dev:'1',ino:'1'},gameIdentity:{dev:'1',ino:'1'},manifestSha256:hash}};};
 const nativeBytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='),c=>c.charCodeAt(0));
 const digest=async(bytes:Uint8Array)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes))),n=>n.toString(16).padStart(2,'0')).join('');
 const generatedFile=(operation:string)=>{
  if(operation.startsWith('tripo.')){const json=new TextEncoder().encode(JSON.stringify({asset:{version:'2.0'},scene:0,scenes:[{nodes:[]}]})),length=Math.ceil(json.length/4)*4,bytes=new Uint8Array(20+length),header=new DataView(bytes.buffer);header.setUint32(0,0x46546c67,true);header.setUint32(4,2,true);header.setUint32(8,bytes.length,true);header.setUint32(12,length,true);header.setUint32(16,0x4e4f534a,true);bytes.fill(32,20);bytes.set(json,20);return {bytes,mime:'model/gltf-binary',filename:'result.glb'};}
  if(operation.startsWith('seedance.'))return {bytes:new Uint8Array([0x1a,0x45,0xdf,0xa3]),mime:'video/webm',filename:'result.webm'};
  if(operation.startsWith('elevenlabs.')){const bytes=new Uint8Array(46),v=new DataView(bytes.buffer);bytes.set(new TextEncoder().encode('RIFF'),0);v.setUint32(4,38,true);bytes.set(new TextEncoder().encode('WAVEfmt '),8);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,8000,true);v.setUint32(28,16000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);bytes.set(new TextEncoder().encode('data'),36);v.setUint32(40,2,true);return {bytes,mime:'audio/wav',filename:'result.wav'};}
  return {bytes:nativeBytes,mime:'image/png',filename:'result.png'};
 };
 const providerTokens=new Map<string,{bytes:Uint8Array;mime:string;filename:string}>();state.providerJobs??={};let nextView=0,quotedLimit=0,importName='result.png',importBytes=new Uint8Array(0);
 const provider=async(identity:import('../plugins/pluginClient.js').PluginIdentity,method:string,p:Record<string,unknown>)=>{
  const jobs=state.providerJobs!,account={server:'http://toolbox.test',accountId:'toolbox-account',coins:100};
  if(method==='view.open')return response({viewGeneration:++nextView});if(method==='view.reset')return response({});
  if(method==='nativeImages.readiness')return response({ready:true,plan:'plus',accountRevision:'fixture-subscription',accountLabel:'fixture-owner'});
  if(method==='readiness')return response({ready:true,model:'fake-image-v1',providerRevision:'fixture-revision'});
  if(method==='estimate')return response({paid:true,known:true,usd:0.1,model:p.model});
  if(method==='createProject')return response({id:id()});
  if(method==='generation.operations')return response({...account,operations:['tripo.text','seedance.text','elevenlabs.sfx','elevenlabs.music','elevenlabs.tts'].map(operation=>({operation,cost:10,parameters:{}}))});
  if(method==='generation.capabilities')return response({...account,operation:p.operation,cost:10});
  if(method==='generation.allowance')return response({...account,authorizationCurrent:true,allowance:{active:!!state.allowance,remaining:state.allowance??0}});
  if(method==='cadre-plugin-bridge.gearZero.allowance.quote'){quotedLimit=Number(p.limit);return response({...account,token:'f'.repeat(32),sessionId:identity.sessionId,limit:p.limit,spent:0,held:0,remaining:p.limit});}
  if(method==='cadre-plugin-bridge.gearZero.allowance.confirm'){state.allowance=quotedLimit;save();return response({granted:true});}
  if(['nativeImages.start','createAsset','editAsset','startOperation','generation.submit'].includes(method)){
   const gear=method==='generation.submit',jobId=gear?`genjob_${String(p.requestId)}`:id(),job={id:jobId,requestId:p.requestId as string|undefined,projectId:p.projectId as string|undefined,operation:String(p.operation??'image-generate'),prompt:String(p.prompt),model:p.model as string|undefined,status:'queued'};jobs[jobId]=job;window.__toolboxFixture!.generations++;if(gear)state.allowance=(state.allowance??0)-10;save();return response(gear?{request:{jobId,status:'queued'},job:{assets:[]}}:job);
  }
  const job=method==='generation.job'?Object.values(jobs).find(j=>j.requestId===p.requestId):jobs[String(p.id??p.operationId)];
  if(method==='nativeImages.get'||method==='getOperation'||method==='generation.job'){
   if(!job)throw new Error('Missing retained fake provider job.');job.status='completed';save();return response(method==='generation.job'?{request:{jobId:job.id,status:'completed'},job:{assets:[`genasset_${job.requestId}`]}}:{...job,...(method==='nativeImages.get'?{result:{bytes:nativeBytes.length,sha256:await digest(nativeBytes),width:1,height:1}}:{resultVersionId:'fixture-version'})});
  }
  if(method==='nativeImages.read'){const offset=Number(p.offset);return response({offset,total:nativeBytes.length,sha256:await digest(nativeBytes),base64:btoa(String.fromCharCode(...nativeBytes.subarray(offset,offset+24576)))});}
  if(method==='assets.detail'){const file=generatedFile(Object.values(jobs).find(j=>`genasset_${j.requestId}`===p.assetId)?.operation??'image-generate');return response({assetId:p.assetId,sha256:await digest(file.bytes),sizeBytes:file.bytes.length});}
  if(method==='getProject')return response({project:{id:p.projectId,versions:{'fixture-version':{id:'fixture-version',sha256:await digest(nativeBytes)}}}});
  if(method==='downloadToken'||method==='assets.read'){const token=id().replaceAll('-',''),file=method==='assets.read'?generatedFile(Object.values(jobs).find(j=>`genasset_${j.requestId}`===p.assetId)?.operation??'image-generate'):{bytes:nativeBytes,mime:'image/png',filename:'result.png'};providerTokens.set(token,file);return response({token,filename:file.filename,mime:file.mime,byteLength:file.bytes.length,expiresAt:new Date(Date.now()+60000).toISOString()});}
  throw new Error('This fake provider does not implement '+method);
 };

 setPluginHostRuntime({...previous,async download(identity,token){const file=providerTokens.get(token.token);return file?{bytes:file.bytes,mime:file.mime,filename:file.filename}:previous.download(identity,token);},async call(identity,method,raw){
  if(identity.instanceId?.startsWith('toolbox-')&&identity.pluginId!=='cadre.game-design'){try{return await provider(identity,method,(raw??{}) as Record<string,unknown>);}catch(error){return {ok:false,error:{message:String(error)}};}}
  if(identity.pluginId!=='cadre.game-design'||!method.startsWith('toolbox.')&&!method.startsWith('catalogue.import.'))return previous.call(identity,method,raw);
  const p=(raw??{}) as Record<string,unknown>,gameId=identity.workspacePath?.endsWith('/moon')?'moon':identity.workspacePath?.endsWith('/broken')?'broken':'garden',title=gameId==='moon'?'Moon workshop':'Rain garden';
  try{
   if(p.game)throw new Error('This fixture has one adopted game.');
   if(method==='toolbox.shelf'){
    scope(p,gameId);if(gameId==='broken')throw new Error('This game manifest is missing.');
    return response({gameId,title,version:null,results:[{id:'11111111-1111-4111-8111-111111111111',name:gameId==='moon'?'Moon robot reference':'Rain portrait',kind:gameId==='moon'?'model':'image',placement:'reference',createdAt:1,parent:null}]});
   }
   if(method==='toolbox.read')return response({...origin(identity.workspacePath),...structuredClone(state),canWrite:true,game:'',gameId,title,offset:0,next:null,requestCount:state.requests.length,resultCount:state.results.length,things:[{id:'hero',name:'Gardener',kind:'image',final:false},{id:'final',name:'Final portrait',kind:'image',final:true}]});
   scope(p,gameId);
   if(method==='toolbox.choices')return response({requests:state.requests,results:state.results});
   if(method==='toolbox.inspect'){if(p.path!=='assets/hero.png')throw new Error('The selected media file is missing.');return response({path:p.path,version:hash,kind:'image',size:128});}
   if(method==='toolbox.saveRequest'){
    if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');
    const draft={parameters:p.parameters??{},...(p.inputAssetId?{inputAssetId:p.inputAssetId}:{}),...(p.sourceAssetId?{sourceAssetId:p.sourceAssetId}:{}),...(p.sourceJobId?{sourceJobId:p.sourceJobId}:{}),...(p.references?{references:p.references}:{}),id:id(),createdAt:Date.now(),operation:p.operation,prompt:p.prompt,input:p.input,inputVersion:p.inputVersion,placement:p.placement,thingId:p.thingId,thingsVersion:p.thingsVersion,retryOf:p.retryOf} as Draft;state.requests.push(draft);state.version=id();save();return response({saved:true,request:draft});
   }
   if(method==='toolbox.draft'||method==='toolbox.request'){
    const draft=state.requests.find(item=>item.id===p.id);if(!draft)throw new Error('Missing saved request.');
    if(method==='toolbox.draft')return response(draft);
    if(draft.placement==='thing'&&draft.thingsVersion!==state.thingsVersion)throw new Error('The target things changed.');
    return response({gameId:'garden',...origin(identity.workspacePath),request:structuredClone(draft),text:`Saved Toolbox request ${draft.id}\n${draft.placement==='reference'?'REFERENCE ONLY':`GAME THING ${draft.thingId}`}\n${draft.prompt}\nObtain the current provider quote and spending consent; preserve originals. This is a draft, not an executed job.`});
   }
   if(method==='catalogue.import.begin'){importName=String(p.name);importBytes=new Uint8Array(Number(p.size));return response({id:id()});}if(method==='catalogue.import.chunk'){const chunk=Uint8Array.from(atob(String(p.base64)),c=>c.charCodeAt(0));importBytes.set(chunk,Number(p.offset));return response({received:Number(p.offset)+chunk.length});}if(method==='catalogue.import.finish')return response({path:`references/imported/${(await digest(importBytes)).slice(0,12)}-${importName}`,version:await digest(importBytes)});
   if(method==='toolbox.record'){
    if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');const resultId=id(),result={id:resultId,name:p.name||p.path,kind:String(p.path).endsWith('.glb')?'model':String(p.path).endsWith('.webm')?'video':String(p.path).endsWith('.wav')?'audio':'image',source:p.path,path:`.cadre/toolbox/results/${resultId}.${String(p.path).split('.').pop()}`,fingerprint:hash,size:128,placement:p.placement,parent:p.parent,requestId:p.requestId,snapshot:'available',sourceState:'unchanged'} as Snapshot;state.results.push(result);state.version=id();save();return response({recorded:true,result});
   }
   if(method==='toolbox.import'){if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');
    if(p.thingId&&p.expectedThingsVersion!==state.thingsVersion)throw new Error('The target things changed.');if(p.thingId==='final'&&p.acknowledgeFinal!==true)throw new Error('Final acknowledgement required.');const path=`assets/imported/toolbox-${id()}.png`;state.imports.push({path,id:String(p.id),thingId:p.thingId as string|undefined});if(p.thingId)state.thingsVersion=id();save();return response({imported:true,path,attached:Boolean(p.thingId)});
   }
   throw new Error('This scenario has no implementation for the requested method.');
  }catch(error){return {ok:false,error:{message:error instanceof Error?error.message:String(error)}};}
 }});
}
