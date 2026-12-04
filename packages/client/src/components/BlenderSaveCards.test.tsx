import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BlenderSaveCards } from './BlenderSaveCards.js';
import { setPluginHostRuntime } from '../plugins/hostRuntime.js';
import { setMachinePlugins, resetPluginRegistry } from '../workbench/pluginRegistry.js';
const { action }=vi.hoisted(()=>({action:vi.fn()}));
vi.mock('../plugins/blenderToolsBridge.js',()=>({runBlenderSaveAction:action}));
const digest='a'.repeat(64),editorId='11111111-1111-4111-8111-111111111111',saveId='22222222-2222-4222-8222-222222222222';
const row={editor:{id:editorId,gameId:'g',thing:'crate',sourcePath:'assets/crate.glb',sourceVersion:digest,savedVersion:'b'.repeat(64),revision:2,chatId:'chat'},save:{id:saveId,revision:1,version:digest,at:1700000000,status:'waiting'},available:true};
const props={machineId:'m',sessionId:'chat',workspacePath:'/game',contextId:'local',writable:true};
const ok=(value:unknown)=>({ok:true,value});
let dispose:()=>void;
afterEach(()=>{cleanup();dispose?.();resetPluginRegistry();vi.clearAllMocks();});
function setup(){
 setMachinePlugins('m',[{enabled:true,manifest:{id:'cadre.3d-previewer',name:'3D Asset Studio',version:'0.8.0',engines:{cadre:'*'},permissions:[],contributions:[]}}]);
 const call=vi.fn(async(_identity,method):Promise<unknown>=>{
  if(method==='blender.editor.saves')return ok({generation:digest,offset:0,rows:[row],next:null,total:1,older:3});
  if(method==='blender.history')return ok({receipts:[]});
  if(method==='model.read')return ok({gameId:'g',path:row.editor.sourcePath,version:digest,thingsVersion:null,things:[{id:'crate',file:row.editor.sourcePath,final:false}]});
  if(method==='blender.program.discover')return ok({selected:{executable:'/Applications/Blender.app/Contents/MacOS/Blender',available:true,changed:false}});
  throw new Error(method);
 });
 const sendInput=vi.fn(()=>true);let writable=true;const anchors=new Set<()=>void>();dispose=setPluginHostRuntime({call,canWrite:()=>writable,currentContextId:()=> 'local',onAnchorStateChanged:listener=>{anchors.add(listener);return()=>anchors.delete(listener);},sendInput,upload:vi.fn(),download:vi.fn()});
 action.mockResolvedValue(ok({id:'33333333-3333-4333-8333-333333333333'}));return {call,sendInput,permission:(value:boolean)=>{writable=value;for(const notify of anchors)notify();}};
}
it('renders immutable save evidence separately from the current document and never sends a turn',async()=>{
 const f=setup();render(<BlenderSaveCards {...props}/>);
 await screen.findByLabelText('Blender save 1 for crate');
 expect(screen.getByText(/Each new card keeps an owner-only byte snapshot/)).toBeDefined();expect(screen.getByText(/Current retained revision 2/)).toBeDefined();
 expect(action).not.toHaveBeenCalled();expect(f.sendInput).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Not now'}));await waitFor(()=>expect(action).toHaveBeenCalled());
 expect(action.mock.calls[0][0]).toMatchObject({machineId:'m',sessionId:'chat',workspacePath:'/game',contextId:'local'});
 expect(action.mock.calls[0][1]).toBe('blender.editor.dismissSave');expect(action.mock.calls[0][2]).toEqual({id:editorId,saveId,expectedGameId:'g'});expect(f.sendInput).not.toHaveBeenCalled();
});
it('reviews only after a gesture and retains both observed save and current document identities',async()=>{
 const f=setup();render(<BlenderSaveCards {...props}/>);await screen.findByLabelText('Blender save 1 for crate');
 fireEvent.click(screen.getByRole('button',{name:'Review current retained document'}));await waitFor(()=>expect(action).toHaveBeenCalled());
 expect(action.mock.calls[0][1]).toBe('blender.editor.export');expect(action.mock.calls[0][2]).toMatchObject({id:editorId,saveId,expectedSavedVersion:row.save.version,expectedVersion:digest,thing:'crate'});
 expect(screen.queryByRole('button',{name:'Put reviewed edits back'})).toBeNull();expect(f.sendInput).not.toHaveBeenCalled();
});
it('drops a late feed after unmounting instead of moving it to the next chat',async()=>{
 const f=setup();let finish!:(value:unknown)=>void;f.call.mockImplementation((_identity,method)=>method==='blender.editor.saves'?new Promise(done=>{finish=done;}):Promise.resolve(ok({receipts:[]})));
 const view=render(<BlenderSaveCards {...props}/>);await waitFor(()=>expect(f.call).toHaveBeenCalled());view.unmount();finish(ok({generation:digest,offset:0,rows:[row],next:null,total:1,older:0}));
 await Promise.resolve();expect(f.call).toHaveBeenCalledTimes(1);expect(action).not.toHaveBeenCalled();
});

it('shows an initial feed failure even when no cards have loaded',async()=>{
 const f=setup();f.call.mockRejectedValue(new Error('Evidence service unavailable'));
 render(<BlenderSaveCards {...props}/>);expect((await screen.findByRole('status')).textContent).toContain('Evidence service unavailable');
});
it('restarts the exact-chat feed after permission returns',async()=>{
 const f=setup();render(<BlenderSaveCards {...props}/>);await screen.findByLabelText('Blender save 1 for crate');
 act(()=>f.permission(false));await waitFor(()=>expect(screen.queryByLabelText('Blender save 1 for crate')).toBeNull());
 const reads=f.call.mock.calls.length;act(()=>f.permission(true));await screen.findByLabelText('Blender save 1 for crate');
 expect(f.call.mock.calls.length).toBeGreaterThan(reads);expect(f.sendInput).not.toHaveBeenCalled();
});
it('requires a new outcome inspection after import and binding uncertainty',async()=>{
 const f=setup(),resultId='33333333-3333-4333-8333-333333333333';let imported=false;
 const saved={...row,save:{...row.save,status:'reviewed',resultId}};
 const receipt=()=>({id:resultId,status:imported?'imported':'ready',gameId:'g',sha256:digest,inspection:imported?'new':'old',report:{editor:{...row.editor},saveEventId:saveId,...(imported?{bindingOutcome:{status:'uncertain'}}:{})}});
 f.call.mockImplementation(async(_identity,method)=>{
  if(method==='blender.editor.saves')return ok({generation:digest,offset:0,rows:[saved],next:null,total:1,older:0});
  if(method==='blender.history')return ok({receipts:[receipt()]});
  if(method==='model.read')return ok({gameId:'g',path:row.editor.sourcePath,version:digest,thingsVersion:null,things:[{id:'crate',file:row.editor.sourcePath,final:false}]});throw new Error(method);
 });
 action.mockImplementation(async(_identity,method)=>{if(method==='blender.putBack')imported=true;return ok({bound:false,path:'assets/imported/result.glb',bindError:'uncertain'});});
 render(<BlenderSaveCards {...props}/>);await screen.findByLabelText('Blender save 1 for crate');
 fireEvent.click(screen.getByRole('button',{name:'Restore reviewed export'}));await screen.findByRole('button',{name:'Put reviewed edits back'});
 const details=screen.getByText('Inspect export and recovery report').parentElement as HTMLDetailsElement;details.open=true;fireEvent(details,new Event('toggle'));
 const checkbox=screen.getByRole('checkbox') as HTMLInputElement;fireEvent.click(checkbox);expect(checkbox.checked).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'Put reviewed edits back'}));await screen.findByText(/game binding needs inspection/);
 await waitFor(()=>expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false));expect((screen.getByRole('button',{name:'Close inspected review'}) as HTMLButtonElement).disabled).toBe(true);
});
it('explicitly inspects and closes a missing exact save receipt',async()=>{
 const f=setup(),resultId='33333333-3333-4333-8333-333333333333';
 f.call.mockImplementation(async(_identity,method)=>method==='blender.editor.saves'?ok({generation:digest,offset:0,rows:[{...row,save:{...row.save,status:'reviewed',resultId}}],next:null,total:1,older:0}):ok({receipts:[]}));
 render(<BlenderSaveCards {...props}/>);await screen.findByText(/receipt unavailable/);fireEvent.click(screen.getByRole('checkbox'));fireEvent.click(screen.getByRole('button',{name:'Close inspected review'}));
 await waitFor(()=>expect(action).toHaveBeenCalled());expect(action.mock.calls[0][2]).toMatchObject({resultId,saveId,expectedResultStatus:'missing-receipt',expectedInspection:'missing-receipt'});
});
it('hides save evidence and stops polling when the daemon reports an unsupported connection or OS',async()=>{
 for(const reply of [
  {ok:false,error:{code:'LOCAL_MAC_REQUIRED',message:'Fixed Blender tools currently require a local Mac connection'}},
  {ok:false,error:{code:'SCENE_ASSET',message:'Fixed Blender tools currently require a local Mac connection'}},
  {ok:false,error:{code:'OWNER_REQUIRED',message:'Blender tools require the local workspace owner'}},
 ]){
  vi.useFakeTimers();
  try{
   const f=setup();
   f.call.mockResolvedValue(reply);
   render(<BlenderSaveCards {...props}/>);
   await act(async()=>{await Promise.resolve();await Promise.resolve();});
   expect(f.call).toHaveBeenCalledTimes(1);
   expect(screen.queryByRole('region',{name:'Blender save evidence'})).toBeNull();
   expect(screen.queryByRole('status')).toBeNull();
   await act(async()=>{await vi.advanceTimersByTimeAsync(6000);});
   expect(f.call).toHaveBeenCalledTimes(1);
   expect(screen.queryByRole('region',{name:'Blender save evidence'})).toBeNull();
  }finally{
   cleanup();dispose?.();resetPluginRegistry();vi.clearAllMocks();vi.useRealTimers();
  }
 }
});
it('clears a transient initial feed error once a subsequent poll succeeds with no saves',async()=>{
 vi.useFakeTimers();
 try{
  const f=setup();
  let failing=true;
  f.call.mockImplementation(async(_identity,method)=>{
   if(failing)throw new Error('Evidence service unavailable');
   if(method==='blender.editor.saves')return ok({generation:digest,offset:0,rows:[],next:null,total:0,older:0});
   return ok({receipts:[]});
  });
  render(<BlenderSaveCards {...props}/>);
  await act(async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  expect(screen.getByRole('status').textContent).toContain('Evidence service unavailable');
  failing=false;
  await act(async()=>{await vi.advanceTimersByTimeAsync(2500);});
  expect(screen.queryByRole('region',{name:'Blender save evidence'})).toBeNull();
 }finally{
  vi.useRealTimers();
 }
});
it('preserves an explicit action notice across subsequent background polls without hiding later feed failures',async()=>{
 vi.useFakeTimers();
 try{
  const f=setup();
  let failFeed=false;
  const baseImpl=f.call.getMockImplementation()!;
  f.call.mockImplementation(async(id,method)=>{
   if(failFeed)throw new Error('Evidence service unavailable');
   return baseImpl(id,method);
  });
  action.mockRejectedValueOnce(new Error('Blender action rejected'));
  render(<BlenderSaveCards {...props}/>);
  await act(async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  expect(screen.getByLabelText('Blender save 1 for crate')).toBeDefined();
  fireEvent.click(screen.getByRole('button',{name:'Not now'}));
  await act(async()=>{await Promise.resolve();await Promise.resolve();});
  expect(screen.getByRole('status').textContent).toContain('Blender action rejected');
  await act(async()=>{await vi.advanceTimersByTimeAsync(2500);});
  expect(screen.getByRole('status').textContent).toContain('Blender action rejected');
  failFeed=true;
  await act(async()=>{await vi.advanceTimersByTimeAsync(2500);});
  expect(screen.getByRole('status').textContent).toContain('Blender action rejected');
  expect(screen.getByRole('status').textContent).toContain('Evidence service unavailable');
 }finally{
  vi.useRealTimers();
 }
});
