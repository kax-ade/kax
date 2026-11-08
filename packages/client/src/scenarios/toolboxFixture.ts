import {registerToolboxShelvesBridge} from '../plugins/toolboxShelvesBridge.js';
import {IndexedLibraryRepository,type LibraryRepository} from '../plugins/gameLibraryStore.js';
import type {StoreApi} from 'zustand/vanilla';
import type {SessionState} from '../store/store.js';
import type {Controller} from '../store/controller.js';
import {bundledPluginRuntime} from '../plugins/bundled/host.js';
import {registerGameCatalogueBridge} from '../plugins/gameCatalogueBridge.js';
import {requirePluginHostRuntime,setPluginHostRuntime} from '../plugins/hostRuntime.js';
type Draft={id:string;operation:string;prompt:string;input:string;inputVersion:string|null;placement:string;thingId:string;thingsVersion:string|null;retryOf:string|null;createdAt:number};
type Snapshot={id:string;name:string;kind:string;source:string;path:string;fingerprint:string;size:number;placement:string;parent:string|null;requestId:string|null;snapshot:string;sourceState:string};
type State={requests:Draft[];results:Snapshot[];version:string|null;thingsVersion:string;imports:{path:string;thingId?:string;id:string}[]};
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
 setPluginHostRuntime({...previous,async call(identity,method,raw){
  if(identity.pluginId!=='cadre.game-design'||!method.startsWith('toolbox.'))return previous.call(identity,method,raw);
  const p=(raw??{}) as Record<string,unknown>,gameId=identity.workspacePath?.endsWith('/moon')?'moon':identity.workspacePath?.endsWith('/broken')?'broken':'garden',title=gameId==='moon'?'Moon workshop':'Rain garden';
  try{
   if(p.game)throw new Error('This fixture has one adopted game.');
   if(method==='toolbox.shelf'){
    scope(p,gameId);if(gameId==='broken')throw new Error('This game manifest is missing.');
    return response({gameId,title,version:null,results:[{id:'11111111-1111-4111-8111-111111111111',name:gameId==='moon'?'Moon robot reference':'Rain portrait',kind:gameId==='moon'?'model':'image',placement:'reference',createdAt:1,parent:null}]});
   }
   if(method==='toolbox.read')return response({...structuredClone(state),canWrite:true,game:'',gameId,title,offset:0,next:null,requestCount:state.requests.length,resultCount:state.results.length,things:[{id:'hero',name:'Gardener',kind:'image',final:false},{id:'final',name:'Final portrait',kind:'image',final:true}]});
   scope(p,gameId);
   if(method==='toolbox.choices')return response({requests:state.requests,results:state.results});
   if(method==='toolbox.inspect'){if(p.path!=='assets/hero.png')throw new Error('The selected media file is missing.');return response({path:p.path,version:hash,kind:'image',size:128});}
   if(method==='toolbox.saveRequest'){
    if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');
    const draft={id:id(),createdAt:Date.now(),operation:p.operation,prompt:p.prompt,input:p.input,inputVersion:p.inputVersion,placement:p.placement,thingId:p.thingId,thingsVersion:p.thingsVersion,retryOf:p.retryOf} as Draft;state.requests.push(draft);state.version=id();save();return response({saved:true,request:draft});
   }
   if(method==='toolbox.draft'||method==='toolbox.request'){
    const draft=state.requests.find(item=>item.id===p.id);if(!draft)throw new Error('Missing saved request.');
    if(method==='toolbox.draft')return response(draft);
    if(draft.placement==='thing'&&draft.thingsVersion!==state.thingsVersion)throw new Error('The target things changed.');
    return response({gameId:'garden',text:`Saved Toolbox request ${draft.id}\n${draft.placement==='reference'?'REFERENCE ONLY':`GAME THING ${draft.thingId}`}\n${draft.prompt}\nObtain the current provider quote and spending consent; preserve originals. This is a draft, not an executed job.`});
   }
   if(method==='toolbox.record'){
    if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');const resultId=id(),result={id:resultId,name:p.name||p.path,kind:'image',source:p.path,path:`.cadre/toolbox/results/${resultId}.png`,fingerprint:hash,size:128,placement:p.placement,parent:p.parent,requestId:p.requestId,snapshot:'available',sourceState:'unchanged'} as Snapshot;state.results.push(result);state.version=id();save();return response({recorded:true,result});
   }
   if(method==='toolbox.import'){if(p.expectedVersion!==state.version)throw new Error('The Toolbox changed.');
    if(p.thingId&&p.expectedThingsVersion!==state.thingsVersion)throw new Error('The target things changed.');if(p.thingId==='final'&&p.acknowledgeFinal!==true)throw new Error('Final acknowledgement required.');const path=`assets/imported/toolbox-${id()}.png`;state.imports.push({path,id:String(p.id),thingId:p.thingId as string|undefined});if(p.thingId)state.thingsVersion=id();save();return response({imported:true,path,attached:Boolean(p.thingId)});
   }
   throw new Error('This scenario has no implementation for the requested method.');
  }catch(error){return {ok:false,error:{message:error instanceof Error?error.message:String(error)}};}
 }});
}
