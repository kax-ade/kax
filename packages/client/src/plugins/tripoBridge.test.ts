import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {PluginBridgeSession,resetPluginBridgeMethods,type PluginBridgeCallRequest} from '../workbench/pluginBridge.js';
import {setPluginHostRuntime,resetPluginHostRuntime,type PluginHostRuntime} from './hostRuntime.js';
import {registerTripoBridge,TRIPO_REVIEW,TRIPO_AUTHORIZE,TRIPO_COIN_REVIEW,TRIPO_COIN_CONFIRM,reviewTripoCoinException} from './tripoBridge.js';
const {confirm}=vi.hoisted(()=>({confirm:vi.fn()}));
vi.mock('./pluginConfirm.js',()=>({confirmPluginAction:confirm,TRIPO_CONFIRM_EFFECT:'plugin.confirm.effectTripoMembership'}));
const id='11111111-1111-4111-8111-111111111111';
const identity={pluginId:'cadre.tripo',contributionId:'cadre.tripo.editor',machineId:'mac',instanceId:'pane',sessionId:'chat',contextId:'local'};
const review={token:'f'.repeat(32),account:{accountId:'original-account',email:'owner@example.test',membership:'basic',credits:100},prompt:'a wooden bird',faces:5000,public:true,root:'/game',sessionId:'chat'};
let nonce=0;
function setup(){
 let writable=true,local=true;
 const runtime:PluginHostRuntime={call:vi.fn(async(_who,method)=>({ok:true,value:method===TRIPO_REVIEW?review:{id,accountId:'original-account',status:'working'}})),canWrite:()=>writable,sendInput:()=>false,upload:async()=>null,download:async()=>({filename:'',mime:'',bytes:new Uint8Array()})};
 setPluginHostRuntime(runtime);registerTripoBridge({isLocal:()=>local});
 const session=new PluginBridgeSession(identity,()=>writable);
 return {runtime,session,deny:()=>{writable=false;},remote:()=>{local=false;},handle:(method:string,params:unknown={})=>session.handle({type:'cadre-plugin-bridge.call',nonce:`tripo-${++nonce}`,ts:Date.now(),...identity,method,params} as PluginBridgeCallRequest)};
}
beforeEach(()=>{vi.stubGlobal('crypto',webcrypto);confirm.mockResolvedValue(true);});
afterEach(()=>{resetPluginBridgeMethods();resetPluginHostRuntime();vi.clearAllMocks();vi.unstubAllGlobals();});
it('reviews complete native account, visibility and prompt before one native approval and dispatch',async()=>{
 const f=setup();expect(await f.handle('host.generate',{prompt:'a wooden bird',confirmed:true,token:'forged'})).toMatchObject({result:{ok:true,value:{id}}});
 const calls=vi.mocked(f.runtime.call).mock.calls;expect(calls.map(c=>c[1])).toEqual([TRIPO_REVIEW,TRIPO_AUTHORIZE,'generation.submit']);
 expect(calls[0]![2]).toMatchObject({prompt:'a wooden bird',id:expect.any(String)});expect(calls[1]![2]).toEqual({token:review.token});expect(calls[2]![2]).toEqual({id});
 const text=confirm.mock.calls[0]![0].params.text;expect(text).toContain('PUBLIC');expect(text).toContain('original-account');expect(text).toContain('exact credit price is unknown');expect(confirm.mock.calls[0]![1].effectLabel).toBe('plugin.confirm.effectTripoMembership');
});
it('owner approval for the model tool does not itself send a paid generation',async()=>{
 const f=setup();await f.handle('host.approve',{prompt:'a wooden bird'});expect(vi.mocked(f.runtime.call).mock.calls.map(c=>c[1])).toEqual([TRIPO_REVIEW,TRIPO_AUTHORIZE]);
});
it.each(['denied','permission','remote','teardown','runtime'])('refuses %s while native review is displayed before any approval',async(change)=>{
 const f=setup();confirm.mockImplementationOnce(async()=>{if(change==='permission')f.deny();if(change==='remote')f.remote();if(change==='teardown')f.session.dispose();if(change==='runtime')setPluginHostRuntime({...f.runtime});return change!=='denied';});
 await f.handle('host.generate',{prompt:'a wooden bird'});expect(vi.mocked(f.runtime.call).mock.calls.map(c=>c[1])).toEqual([TRIPO_REVIEW]);
});
it('shows data handling before a native email code is requested, without trusting frame confirmation',async()=>{
 const f=setup();confirm.mockResolvedValueOnce(false);await f.handle('host.auth.start',{email:'owner@example.test',confirmed:true});expect(f.runtime.call).not.toHaveBeenCalled();
 expect(confirm.mock.calls[0]![0].params.text).toContain('macOS Keychain');
 await f.handle('host.auth.start',{email:'owner@example.test'});expect(f.runtime.call).toHaveBeenCalledWith(identity,'cadre-plugin-bridge.tripo.auth.start',{email:'owner@example.test',confirmed:true});
});
it('reviews simplify and retexture model edit operations with source project disclosure',async()=>{
 const f=setup();
 for(const tool of ['simplify','retexture'] as const){
  vi.mocked(f.runtime.call).mockImplementationOnce(async()=>({ok:true,value:{...review,tool,prompt:'',faces:1500,modelProject:'project-1'}}));
  expect(await f.handle('host.generate',{tool,modelProject:'project-1',faces:1500})).toMatchObject({result:{ok:true,value:{id}}});
  const text=confirm.mock.calls.at(-1)![0].params.text;
  expect(text).toContain(`Run the Tripo ${tool} operation`);
  expect(text).toContain('"modelProject":"project-1"');
  expect(text).toContain('Inherited from source Tripo project');
 }
});
it('binds explicit coin exceptions to canonical exact request and only confirms after owner review',async()=>{
 const f=setup(),request={operation:'tripo.text',prompt:'a bird',expectedFunding:{automaticId:id},parameters:{b:2,a:1}},exception='22222222-2222-4222-8222-222222222222';
 vi.mocked(f.runtime.call).mockImplementation(async(_who,method)=>({ok:true,value:method===TRIPO_COIN_REVIEW?{token:review.token,request:{...request,parameters:{a:1,b:2}},reason:'person_asked',detail:'chosen',tripoAccountId:'own',zeroAccountId:'coins',server:'local'}:{tripoException:exception}}));
 expect(await reviewTripoCoinException(identity,request,'person_asked','chosen',new AbortController().signal,()=>{})).toBe(exception);
 expect(f.runtime.call).toHaveBeenLastCalledWith(identity,TRIPO_COIN_CONFIRM,{token:review.token});
 vi.mocked(f.runtime.call).mockResolvedValueOnce({ok:true,value:{token:review.token,request:{...request,prompt:'changed'},reason:'person_asked',detail:'chosen'}});
 await expect(reviewTripoCoinException(identity,request,'person_asked','chosen',new AbortController().signal,()=>{})).rejects.toThrow('Invalid native coin-route');
});
