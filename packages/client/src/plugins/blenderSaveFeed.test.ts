import { expect, it, vi } from 'vitest';
import { readBlenderSaveFeed } from './blenderSaveFeed.js';
const identity = { machineId:'m', sessionId:'chat', workspacePath:'/game', contextId:'local', pluginId:'cadre.3d-previewer', contributionId:'cadre.3d-previewer.editor', instanceId:'saves' };
const digest='a'.repeat(64);
const row=(n:number)=>({editor:{id:'11111111-1111-4111-8111-111111111111',gameId:'g',thing:'crate',sourcePath:'crate.glb',sourceVersion:digest,savedVersion:digest,revision:n,chatId:'chat'},save:{id:`22222222-2222-4222-8222-${String(n).padStart(12,'0')}`,revision:n,version:digest,at:100,status:'waiting'},available:true});
const ok=(value:unknown)=>({ok:true,value});
it('reads every generation-bound page, preserving exact chat identity',async()=>{
 const call=vi.fn(async(_identity,_method,p)=>ok({generation:digest,offset:p.offset,rows:p.offset?[row(2)]:[row(1)],next:p.offset?null:1,total:2,older:7}));
 const answer=await readBlenderSaveFeed({call},identity,new AbortController().signal);
 expect(answer.rows).toHaveLength(2);expect(answer.older).toBe(7);
 expect(call.mock.calls.every(([actual])=>actual===identity)).toBe(true);expect(call.mock.calls[1][2]).toEqual({offset:1,generation:digest});
});
it('restarts the whole snapshot after a mutable-status generation change',async()=>{
 let first=true;
 const call=vi.fn(async(_identity,_method,p)=>{
  if(p.offset&&first){first=false;return {ok:false,error:{message:'changed'}};}
  return ok({generation:first?digest:'b'.repeat(64),offset:p.offset,rows:[row(p.offset?2:1)],next:p.offset?null:1,total:2,older:first?0:1});
 });
 const answer=await readBlenderSaveFeed({call},identity,new AbortController().signal);
 expect(answer.rows).toHaveLength(2);expect(answer.older).toBe(1);expect(call.mock.calls.map(c=>c[2].offset)).toEqual([0,1,0,1]);
});
it('refuses foreign-chat data, duplicate events and broken continuation',async()=>{
 const foreign=row(1);foreign.editor.chatId='another';
 const foreignCall=vi.fn(async()=>ok({generation:digest,offset:0,rows:[foreign],next:null,total:1,older:0}));
 await expect(readBlenderSaveFeed({call:foreignCall},identity,new AbortController().signal)).rejects.toThrow('exact chat');
 const duplicate=vi.fn(async()=>ok({generation:digest,offset:0,rows:[row(1),row(1)],next:null,total:2,older:0}));
 await expect(readBlenderSaveFeed({call:duplicate},identity,new AbortController().signal)).rejects.toThrow();
 const call=vi.fn(async()=>ok({generation:digest,offset:0,rows:[row(1)],next:0,total:2,older:0}));
 await expect(readBlenderSaveFeed({call},identity,new AbortController().signal)).rejects.toThrow('continuation');
});
it('cancels a late response without fetching another page',async()=>{
 const abort=new AbortController();let finish!:(value:unknown)=>void;
 const call=vi.fn(()=>new Promise(done=>{finish=done;}));const pending=readBlenderSaveFeed({call},identity,abort.signal);
 abort.abort();finish(ok({generation:digest,offset:0,rows:[row(1)],next:1,total:2,older:0}));
 await expect(pending).rejects.toThrow('original');expect(call).toHaveBeenCalledTimes(1);
});
it('does not retry permanent local-Mac or owner refusals',async()=>{
 for(const reply of [
  {ok:false,error:{code:'LOCAL_MAC_REQUIRED',message:'Fixed Blender tools currently require a local Mac connection'}},
  {ok:false,error:{code:'SCENE_ASSET',message:'Fixed Blender tools currently require a local Mac connection'}},
  {ok:false,error:{code:'SCENE_ASSET',message:'Fixed Blender tools currently require macOS.'}},
  {ok:false,error:{code:'OWNER_REQUIRED',message:'Blender tools require the local workspace owner'}},
 ]){
  const call=vi.fn(async()=>reply);
  await expect(readBlenderSaveFeed({call},identity,new AbortController().signal)).rejects.toThrow(reply.error.message);
  expect(call).toHaveBeenCalledTimes(1);
 }
});
