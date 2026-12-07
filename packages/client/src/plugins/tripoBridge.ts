import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity as Identity } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { confirmPluginAction, TRIPO_CONFIRM_EFFECT } from './pluginConfirm.js';
export const TRIPO_REVIEW='cadre-plugin-bridge.tripo.review';
export const TRIPO_AUTHORIZE='cadre-plugin-bridge.tripo.authorize';
export const TRIPO_COIN_REVIEW='cadre-plugin-bridge.tripo.coin.review';
export const TRIPO_COIN_CONFIRM='cadre-plugin-bridge.tripo.coin.confirm';
type ObjectValue=Record<string,unknown>;
const object=(v:unknown):ObjectValue=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid Tripo response.');return v as ObjectValue;};
function canonical(v:unknown):unknown {if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).filter(([,value])=>value!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,canonical(value)]));return v;}
const stable=(v:unknown)=>JSON.stringify(canonical(v));
export async function tripoCall<T>(identity:Identity,method:string,params:unknown={}):Promise<T>{const answer=object(await requirePluginHostRuntime().call(identity,method,params));if(answer.ok!==true)throw new Error(String(object(answer.error).message??'Tripo request failed. Its original receipt was retained.'));return answer.value as T;}
function validateReview(raw:unknown){const q=object(raw),a=object(q.account),tool=typeof q.tool==='string'?q.tool:'text-model';q.tool=tool;if(typeof q.token!=='string'||!/^[a-f0-9]{32}$/.test(q.token)||typeof q.prompt!=='string'||q.prompt.length>4000||!['text-model','image-model','multiview-model','rig','animate','simplify','retexture'].includes(tool)||typeof q.public!=='boolean'||typeof q.faces!=='number'||q.faces<1000||q.faces>100000||typeof a.accountId!=='string'||typeof a.email!=='string'||typeof q.root!=='string'||typeof q.sessionId!=='string')throw new Error('Invalid native Tripo review.');return q;}
export function tripoReviewText(raw:unknown){const q=validateReview(raw),a=object(q.account),editOp=['rig','animate','simplify','retexture'].includes(String(q.tool)),visibility=editOp?'Inherited from source Tripo project (this edit operation does not set a new visibility flag; Basic-plan projects remain public).':q.public?'PUBLIC — anyone may see this prompt and model. Basic-plan output is public regardless of the private preference.':'PRIVATE — Cadre requests private output; an unknown plan never changes this to public.';return `Run the Tripo ${String(q.tool)} operation with your own Tripo Studio account.\nAccount: ${String(a.email)} (${String(a.accountId)})\nMembership: ${String(a.membership??'unknown')}\nTripo credits now: ${a.credits===null?'unknown':String(a.credits)}; exact credit price is unknown. These are separate from Gear Zero coins.\nVisibility: ${visibility}\nPrompt: ${String(q.prompt)}\nFaces: ${String(q.faces)}\nSource assets/project: ${JSON.stringify({pictures:q.pictures??[],modelProject:q.modelProject??null,rig:q.rig??null,animations:q.animations??[]})}\nNative chat: ${String(q.sessionId)}\nWorkspace: ${String(q.root)}\nThis approves one provider operation and its GLB export, which may consume Tripo credits. Interrupted submissions/exports are never replayed. Cancellation does not refund credits. Results stay separate until explicit Toolbox copy/import.`;}
async function confirm(identity:Identity,signal:AbortSignal,text:string){return confirmPluginAction({nonce:crypto.randomUUID(),pluginId:identity.pluginId,contributionId:identity.contributionId,instanceId:identity.instanceId??'',machineId:identity.machineId,sessionId:identity.sessionId,method:'tripo.owner-review',effect:'gesture',params:{text}},{pluginName:'Tripo Membership',effectLabel:TRIPO_CONFIRM_EFFECT},signal);}
export async function reviewTripoCoinException(identity:Identity,request:ObjectValue,reason:string,detail:string,signal:AbortSignal,check:()=>void,failedJob?:string){
 check();const q=await tripoCall<ObjectValue>(identity,TRIPO_COIN_REVIEW,{request,reason,detail,...(failedJob?{failedJob}:{})});check();
 if(typeof q.token!=='string'||!/^[a-f0-9]{32}$/.test(q.token)||q.reason!==reason||q.detail!==detail||stable(q.request)!==stable(request))throw new Error('Invalid native coin-route review.');
 if(!await confirm(identity,signal,`Use Gear Zero coins for this exact ${String(request.operation??'model')} request instead of the connected Tripo own-credit account?\nReason: ${reason}: ${detail}\nTripo account: ${String(q.tripoAccountId)}\nGear Zero account: ${String(q.zeroAccountId)}\nEnvironment: ${String(q.server)}\nExact request: ${JSON.stringify(request)}\nThis records a once-only route exception. It does not refund, settle or retry any uncertain Tripo charge. Gear Zero's separately reviewed funding and exact price still apply.`))return undefined;
 check();const receipt=await tripoCall<ObjectValue>(identity,TRIPO_COIN_CONFIRM,{token:q.token});check();if(typeof receipt.tripoException!=='string'||!/^[a-f0-9-]{36}$/.test(receipt.tripoException))throw new Error('Invalid retained coin-route exception.');return receipt.tripoException;
}
export function registerTripoBridge(options:{isLocal(identity:Identity):boolean}){
 const methods=['host.context','readiness','auth.finish','auth.logout','jobs.list','jobs.get','jobs.refresh','jobs.read','jobs.candidates','generation.submit','host.auth.start','host.generate','host.approve','host.cancel','host.adopt'] as const;
 const off=methods.map(method=>registerMachinePluginBridgeMethod('cadre.tripo','cadre.tripo.editor',method,{requiresWrite:!['host.context','readiness','jobs.list','jobs.get','jobs.read'].includes(method),effect:'read',async handler(raw,identity,context){
  const p=object(raw??{});if(JSON.stringify(p).length>24000)throw new Error('Tripo parameters exceed the native limit.');const runtime=requirePluginHostRuntime(),controller=new AbortController(),cleanup=context.registerCleanup(()=>controller.abort());
  const check=()=>{if(controller.signal.aborted||requirePluginHostRuntime()!==runtime||!options.isLocal(identity)||(identity.sessionId&&!runtime.canWrite(identity.machineId,identity.sessionId,identity.workspacePath,identity.contextId)))throw new Error('The original local owner connection changed.');};
  try{check();
   if(method==='host.context')return {ok:true,value:{hasSession:!!identity.sessionId}};
   if(method==='host.auth.start'){
    if(typeof p.email!=='string'||p.email.length>254)throw new Error('Enter a valid Tripo email.');
    if(!await confirm(identity,controller.signal,`Connect your own Tripo Studio account: ${p.email}\nCadre uses Tripo's unofficial Studio web API. Your email and entered code go directly to auth.tripo3d.ai; no password is requested. The session is stored in macOS Keychain or Windows Credential Manager and JWTs stay in native memory. Account credits, prompts and generated models belong to this Tripo account and are separate from Gear Zero coins. Basic-plan generations are public and are reviewed separately before spending.`))return {ok:true,value:{cancelled:true}};
    check();const value=await tripoCall(identity,'cadre-plugin-bridge.tripo.auth.start',{email:p.email,confirmed:true});check();return {ok:true,value};
   }
   if(method==='host.generate'||method==='host.approve'){
    if(!identity.sessionId)throw new Error('Open Tripo Membership from a writable native chat.');
    const q=await tripoCall<ObjectValue>(identity,TRIPO_REVIEW,{...p,id:crypto.randomUUID()});check();
    if(!await confirm(identity,controller.signal,tripoReviewText(q)))return {ok:true,value:{cancelled:true}};
    check();const approved=await tripoCall<ObjectValue>(identity,TRIPO_AUTHORIZE,{token:q.token});check();
    if(method==='host.approve')return {ok:true,value:approved};
    const value=await tripoCall(identity,'generation.submit',{id:approved.id});check();return {ok:true,value};
   }
   if(method==='host.cancel'){const value=await tripoCall(identity,'cadre-plugin-bridge.tripo.cancel',p);check();return {ok:true,value};}
   if(method==='host.adopt'){
    const q=await tripoCall<ObjectValue>(identity,'cadre-plugin-bridge.tripo.adopt.review',p);check();
    if(!await confirm(identity,controller.signal,`Recover selected Tripo output ${String(q.operator)} in project ${String(q.project)} for native request ${String(p.id)}?\nThis candidate's prompt, settings and ownership as the original charge were NOT verified. Other Tripo Studio work can appear here. Cadre binds this exact output exclusively to this receipt, but keeps the original uncertain charge recorded and blocks new generation. This does not refund, settle or resend that charge.`))return {ok:true,value:{cancelled:true}};
    check();const value=await tripoCall(identity,'cadre-plugin-bridge.tripo.adopt.confirm',{id:p.id,token:q.token});check();return {ok:true,value};
   }
   const value=await tripoCall(identity,method,p);check();return {ok:true,value};
  }finally{cleanup();}
 }}));return()=>off.forEach(dispose=>dispose());
}
