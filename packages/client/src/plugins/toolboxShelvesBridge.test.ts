import {afterEach,expect,it,vi} from 'vitest';
import {ToolboxShelvesActions,type ToolboxShelvesSupport} from './toolboxShelvesBridge.js';
import {emptyLibrary,type LibraryRepository} from './gameLibraryStore.js';
import type {PluginMachineBridgeIdentity} from '../workbench/pluginBridge.js';
const {call}=vi.hoisted(()=>({call:vi.fn()}));
vi.mock('./hostRuntime.js',()=>({requirePluginHostRuntime:()=>({call})}));
const identity:PluginMachineBridgeIdentity={pluginId:'cadre.game-design',contributionId:'cadre.game-design.toolbox',instanceId:'frame',machineId:'local-machine',workspacePath:'/garden',sessionId:'chat',contextId:'local'};
const id='11111111-1111-4111-8111-111111111111';
const result={id,name:'Rain reference',kind:'image',placement:'reference',createdAt:1,parent:null};
const actions:ToolboxShelvesActions[]=[];
afterEach(()=>{actions.splice(0).forEach(a=>a.dispose());vi.useRealTimers();vi.clearAllMocks();});
function fixture(){
 const document=emptyLibrary();document.library.games=[{id:'garden',path:'/garden',title:'Garden',engine:'godot',pinned:false,unlisted:false},{id:'moon',path:'/moon',title:'Moon',engine:'web',pinned:false,unlisted:false},{id:'hidden',path:'/hidden',title:'Hidden',engine:'web',pinned:false,unlisted:true}];
 let current=true,scope='scope';const watches=new Set<()=>void>(),cleanups=new Set<()=>void>();
 const openOrigin=vi.fn(async(_identity:PluginMachineBridgeIdentity,_path:string,live:()=>boolean,validate:()=>Promise<void>)=>{await validate();return live();});
 const support:ToolboxShelvesSupport={current:()=>current,scope:()=>scope,libraryScope:()=> 'owner-library',watch:fn=>{watches.add(fn);return()=>{watches.delete(fn);};},openOrigin};
 const repository={read:vi.fn(async()=>structuredClone(document)),update:vi.fn()} as unknown as LibraryRepository;
 const action=new ToolboxShelvesActions(support,repository);actions.push(action);
 const context={canWrite:true,takeBlob:()=>undefined,registerCleanup:(fn:()=>void)=>{cleanups.add(fn);return()=>{cleanups.delete(fn);};}};
 call.mockImplementation(async(_identity, _method,params)=>({ok:true,value:{gameId:params.expectedGameId,title:'Shelf title',version:null,results:[result]}}));
 const run=(method:'begin'|'read'|'open'|'cancel',raw:unknown,who=identity)=>action.run(method,raw,who,context);
 return {document,support,repository,context,action,run,watches,cleanups,openOrigin,set current(value:boolean){current=value;},set scope(value:string){scope=value;}};
}
async function begin(f:ReturnType<typeof fixture>){return await f.run('begin',{currentGameId:'garden'}) as {token:string;sources:{token:string;title:string;current:boolean}[]};}
it('lists only visible owner-library games without exposing paths, reads with exact project identity',async()=>{
 const f=fixture(),plan=await begin(f);expect(plan.sources.map(s=>s.title)).toEqual(['Garden','Moon']);expect(plan.sources[0]!.current).toBe(true);expect(JSON.stringify(plan)).not.toContain('/moon');
 const params={token:plan.token,source:plan.sources[1]!.token,workspacePath:'/forged',machineId:'foreign',sessionId:'other'};
 expect(await f.run('read',params)).toMatchObject({gameId:'moon',results:[result]});
 expect(call).toHaveBeenCalledWith({...identity,sessionId:undefined,workspacePath:'/moon'},'toolbox.shelf',{game:'',expectedGameId:'moon'});
 expect(f.repository.update).not.toHaveBeenCalled();
});
it('rejects forged plan/source/foreign-frame tokens before calling the machine',async()=>{
 const f=fixture(),plan=await begin(f),params={token:plan.token,source:plan.sources[0]!.token};
 await expect(f.run('read',{...params,token:'forged'})).rejects.toThrow('expired');
 await expect(f.run('read',{...params,source:'forged'})).rejects.toThrow('Choose');
 await expect(f.run('read',params,{...identity,instanceId:'other'})).rejects.toThrow('expired');
 await expect(f.run('read',params,{...identity,workspacePath:'/forged'})).rejects.toThrow('expired');expect(call).not.toHaveBeenCalled();
});
it('holds source errors as explicit partial results and validates response identity and ancestry',async()=>{
 const f=fixture(),plan=await begin(f),params={token:plan.token,source:plan.sources[0]!.token};
 call.mockResolvedValueOnce({ok:false,error:{message:'Manifest missing'}});expect(await f.run('read',params)).toMatchObject({error:'Manifest missing'});
 for(const value of [{gameId:'other',title:'Oops',version:null,results:[]},{gameId:'garden',title:'Garden',version:null,results:[{...result,parent:id}]},{gameId:'garden',title:'Garden',version:null,results:[result,result]}]){
  call.mockResolvedValueOnce({ok:true,value});expect(await f.run('read',params)).toHaveProperty('error');
 }
});
it.each(['revision','path','unlist','scope','offline','frame'])('drops metadata when %s changes during machine read',async change=>{
 const f=fixture(),plan=await begin(f),params={token:plan.token,source:plan.sources[0]!.token};
 call.mockImplementationOnce(async()=>{
  if(change==='revision')f.document.library.revision++;
  if(change==='path')f.document.library.games[0]!.path='/elsewhere';
  if(change==='unlist')f.document.library.games[0]!.unlisted=true;
  if(change==='scope')f.scope='other-owner';
  if(change==='offline')f.current=false;
  if(change==='frame')for(const cleanup of [...f.cleanups])cleanup();
  return {ok:true,value:{gameId:'garden',title:'Garden',version:null,results:[result]}};
 });
 await expect(f.run('read',params)).rejects.toThrow('expired');expect(f.openOrigin).not.toHaveBeenCalled();expect(f.cleanups.size).toBe(0);expect(f.watches.size).toBe(0);
});
it('opens only the original listed game after a fresh manifest and final library check',async()=>{
 const f=fixture(),plan=await begin(f),params={token:plan.token,source:plan.sources[1]!.token};
 expect(await f.run('open',params)).toEqual({opened:true});expect(f.openOrigin).toHaveBeenCalledWith(identity,'/moon',expect.any(Function),expect.any(Function));
 f.openOrigin.mockImplementationOnce(async(_who,_path,_live,validate)=>{f.document.library.revision++;await validate();return true;});
 await expect(f.run('open',params)).rejects.toThrow('expired');
});
it('invalidates the previous and pending plan when beginning a replacement',async()=>{
 const f=fixture();let release!:(value:ReturnType<typeof emptyLibrary>)=>void;
 vi.mocked(f.repository.read).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
 const first=begin(f);const second=await begin(f);release(structuredClone(f.document));await expect(first).rejects.toThrow('expired');
 expect(f.cleanups.size).toBe(1);expect(f.watches.size).toBe(1);expect(await f.run('read',{token:second.token,source:second.sources[0]!.token})).toHaveProperty('results');
});
it('bounds plans and releases replacement, expiry, cancel and disposal registrations',async()=>{
 vi.useFakeTimers();const f=fixture();await begin(f);let plan=await begin(f);expect(f.cleanups.size).toBe(1);
 await f.run('cancel',{token:plan.token});expect(f.cleanups.size).toBe(0);
 plan=await begin(f);vi.advanceTimersByTime(300000);await expect(f.run('read',{token:plan.token,source:plan.sources[0]!.token})).rejects.toThrow('expired');expect(f.watches.size).toBe(0);
 for(let i=0;i<16;i++)await f.run('begin',{}, {...identity,instanceId:`frame${i}`});await expect(begin(f)).rejects.toThrow('Too many');f.action.dispose();expect(f.cleanups.size).toBe(0);expect(f.watches.size).toBe(0);
});
it('refuses readonly/offline owners and corrupt/duplicate library metadata',async()=>{
 const f=fixture();f.context.canWrite=false;await expect(begin(f)).rejects.toThrow('local owner');f.context.canWrite=true;f.current=false;await expect(begin(f)).rejects.toThrow('local owner');f.current=true;
 f.document.library.games.push({...f.document.library.games[0]!});await expect(begin(f)).rejects.toThrow('duplicate');expect(call).not.toHaveBeenCalled();
});
it('fits the 64KiB bridge response for 200 multibyte game titles',async()=>{
 const f=fixture();f.document.library.games=Array.from({length:200},(_,n)=>({id:`game${n}`,path:`/game${n}`,title:'界'.repeat(200),engine:'godot',pinned:false,unlisted:false}));const plan=await begin(f);
 expect(new TextEncoder().encode(JSON.stringify(plan)).byteLength).toBeLessThan(60*1024);expect(plan.sources).toHaveLength(200);
});
it('serializes reads and does not publish a read cancelled while in flight',async()=>{
 const f=fixture(),plan=await begin(f),params={token:plan.token,source:plan.sources[0]!.token};let release!:()=>void;
 call.mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({ok:true,value:{gameId:'garden',title:'Garden',version:null,results:[]}});}));
 const pending=f.run('read',params);await vi.waitFor(()=>expect(call).toHaveBeenCalled());await expect(f.run('read',params)).rejects.toThrow('Wait');await f.run('cancel',{token:plan.token});release();await expect(pending).rejects.toThrow('expired');
});
it('keeps the machine read bound across cancelled/replaced plans',async()=>{
 const f=fixture(),plan=await begin(f);let release!:()=>void;call.mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({ok:true,value:{gameId:'garden',title:'Garden',version:null,results:[]}});}));
 const pending=f.run('read',{token:plan.token,source:plan.sources[0]!.token});await vi.waitFor(()=>expect(call).toHaveBeenCalled());
 const replacement=await begin(f);await expect(f.run('read',{token:replacement.token,source:replacement.sources[0]!.token})).rejects.toThrow('Wait');
 release();await expect(pending).rejects.toThrow('expired');expect(call).toHaveBeenCalledTimes(1);
});
it('accepts names with the same line and tab characters the durable store accepts',async()=>{
 const f=fixture(),plan=await begin(f);call.mockResolvedValueOnce({ok:true,value:{gameId:'garden',title:'Garden',version:null,results:[{...result,name:'Rain\tportrait\nversion\r2'}]}});
 expect(await f.run('read',{token:plan.token,source:plan.sources[0]!.token})).toMatchObject({results:[{name:'Rain\tportrait\nversion\r2'}]});
});

it('marks current only for the loaded folder and game ID, including game subfolders',async()=>{
 const f=fixture();let plan=await f.run('begin',{currentGameId:'garden'},{...identity,workspacePath:'/clone'}) as {sources:{current:boolean}[]};expect(plan.sources.some(s=>s.current)).toBe(false);
 f.document.library.games[0]!.path='/workspace/garden';plan=await f.run('begin',{currentGameId:'garden',game:'garden'},{...identity,workspacePath:'/workspace'}) as typeof plan;expect(plan.sources[0]!.current).toBe(true);
 await expect(f.run('begin',{currentGameId:'garden',game:'../escape'})).rejects.toThrow('valid loaded game');
});
