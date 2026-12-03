import {registerTripoBridge,TRIPO_REVIEW,TRIPO_AUTHORIZE,TRIPO_COIN_REVIEW,TRIPO_COIN_CONFIRM} from '../plugins/tripoBridge.js';
import {requirePluginHostRuntime,setPluginHostRuntime} from '../plugins/hostRuntime.js';
type Job={id:string;accountId:string;prompt:string;faces:number;public:boolean;status:string;progress:number;uncertainCharge:boolean;operator?:string;result?:{bytes:number;sha256:string}};
/** Real package and host controls, with a local simulated account/API. Never connects to Tripo. */
export function installTripoFixture(uncertain=false){
 const previous=requirePluginHostRuntime(),key=`cadre-tripo-fixture-${uncertain}`,state: {jobs:Job[];sends:number;exports:number;coins:number}=JSON.parse(sessionStorage.getItem(key)??'null')??{jobs:uncertain?[{id:'11111111-1111-4111-8111-111111111111',accountId:'tripo-original',prompt:'Lost original bird',faces:5000,public:true,status:'uncertain',progress:0,uncertainCharge:true}]:[],sends:0,exports:0,coins:0};
 const save=()=>sessionStorage.setItem(key,JSON.stringify(state));let connected=true;const reviews=new Map<string,Record<string,unknown>>();
 const account=()=>({connected,ready:connected,email:'owner@example.test',accountId:'tripo-original',membership:'basic',credits:100,creditPriceKnown:false});
 const doc=new TextEncoder().encode(JSON.stringify({asset:{version:'2.0'},scenes:[{nodes:[]}],scene:0})),length=Math.ceil(doc.length/4)*4,bytes=new Uint8Array(20+length),header=new DataView(bytes.buffer);header.setUint32(0,0x46546c67,true);header.setUint32(4,2,true);header.setUint32(8,bytes.length,true);header.setUint32(12,length,true);header.setUint32(16,0x4e4f534a,true);bytes.fill(32,20);bytes.set(doc,20);
 const sha=async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
 registerTripoBridge({isLocal:()=>true});
 setPluginHostRuntime({...previous,async call(identity,method,raw){
  if(identity.pluginId!=='cadre.tripo'){if(identity.pluginId==='cadre.gear-zero-assets'&&method==='generation.submit'){state.coins++;save();}return previous.call(identity,method,raw);}
  const p=(raw??{}) as Record<string,unknown>,respond=(value:unknown)=>({ok:true,value});
  if(method==='readiness')return respond(account());
  if(method==='cadre-plugin-bridge.tripo.auth.start')return respond({sent:true});
  if(method==='auth.finish'){connected=true;return respond({connected});}if(method==='auth.logout'){connected=false;return respond({connected});}
  if(method===TRIPO_REVIEW){const token=crypto.randomUUID().replaceAll('-',''),q={token,account:account(),id:p.id,prompt:p.prompt,faces:p.faces??5000,public:true,root:identity.workspacePath??'/studio',sessionId:identity.sessionId};reviews.set(token,q);return respond(q);}
  if(method===TRIPO_AUTHORIZE){const q=reviews.get(String(p.token));if(!q)throw new Error('Missing original native review');const job:Job={id:String(q.id),accountId:'tripo-original',prompt:String(q.prompt),faces:Number(q.faces),public:true,status:'approved',progress:0,uncertainCharge:false};state.jobs.push(job);save();return respond(job);}
  if(method===TRIPO_COIN_REVIEW){const token=crypto.randomUUID().replaceAll('-','');reviews.set(token,p);return respond({...p,token,tripoAccountId:'tripo-original',zeroAccountId:'toolbox-account',server:'http://toolbox.test'});}
  if(method===TRIPO_COIN_CONFIRM)return respond({tripoException:crypto.randomUUID()});
  if(method==='jobs.list')return respond({jobs:state.jobs.slice().reverse().slice(Number(p.historyOffset??0),Number(p.historyOffset??0)+8),next:null,total:state.jobs.length});
  const job=state.jobs.find(j=>j.id===p.id);if(!job)throw new Error('Missing original Tripo job');
  if(method==='generation.submit'){if(job.status==='approved'){state.sends++;job.status='working';save();}return respond(job);}
  if(method==='cadre-plugin-bridge.tripo.cancel'){job.status='failed';save();return respond(job);}
  if(method==='jobs.candidates')return respond({candidates:[{operator:'external-model',project:'external-project',at:Date.now()}],provenanceVerified:false,newGenerationBlocked:true});
  if(method==='cadre-plugin-bridge.tripo.adopt.review'){const token=crypto.randomUUID().replaceAll('-','');return respond({token,operator:p.operator,project:p.project,job});}
  if(method==='cadre-plugin-bridge.tripo.adopt.confirm'){job.operator='external-model';job.status='working';save();return respond(job);}
  if(method==='jobs.refresh'){if(job.status==='working'){state.exports++;job.progress=100;job.status='completed';job.result={bytes:bytes.length,sha256:await sha()};save();}return respond(job);}
  if(method==='jobs.get')return respond(job);
  if(method==='jobs.read'){const offset=Number(p.offset);return respond({offset,total:bytes.length,sha256:await sha(),base64:btoa(String.fromCharCode(...bytes.subarray(offset,offset+24576)))});}
  throw new Error('Unknown fake Tripo method '+method);
 }});
 window.__tripoFixture=state;
}
declare global {interface Window {__tripoFixture?:{jobs:Job[];sends:number;exports:number;coins:number}}}
