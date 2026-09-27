// Fixed, isolated development setup for the default-off packaged AppKit fixture.
// Requires a freshly packed release sidecar and the official Godot 4.7 editor.
import {readFile,writeFile,mkdir,cp,open,access} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const here=dirname(fileURLToPath(import.meta.url));
const base='/private/tmp/cadre-godot-play-evidence/packaged';
const godot=process.env.GODOT;
if(!godot) throw new Error('Set GODOT to the official Godot 4.7 editor executable');
await access(godot);
try { await access(base+'/state/daemon.lock'); throw new Error('Stop the previous isolated fixture daemon and remove its daemon.lock before setup'); }
catch(error) { if(error.code!=='ENOENT') throw error; }
await mkdir(base+'/state/gui',{recursive:true});
await mkdir(base+'/games',{recursive:true});
for(const [from,to] of [['godot_fixture','3d'],['godot_fixture_2d','2d']])
  await cp(resolve(here,from),base+'/games/'+to,{recursive:true,filter:path=>!path.split('/').includes('.godot')&&!path.endsWith('/native-evidence.json')});
await writeFile(base+'/state/godot-play.json',JSON.stringify({godotPath:godot}));
await writeFile(base+'/tauri-probe.json',JSON.stringify({productName:'Cadre Godot Project Integration',identifier:'dev.cadre.godot-project-integration',app:{windows:[{label:'main',title:'Cadre Godot Project Integration',width:1280,height:820,dragDropEnabled:false}]},bundle:{targets:['app']},build:{beforeBuildCommand:'pnpm --filter @cadre/client build && env -u CARGO_TARGET_DIR pnpm --filter @cadre/client build:sidecar'}}));
const output=await open(base+'/daemon.log','w');
const daemonEnv={...process.env,CADRE_CONFIG_DIR:base+'/state',CADRE_GODOT_PROBE_INPUT:'1'};
delete daemonEnv.CADRE_FAKE_ADAPTER;
const binary=resolve(here,`../binaries/cadre-${process.arch==='arm64'?'aarch64':'x86_64'}-apple-darwin`);
const child=spawn(binary,['up','--port','0','--state-dir',base+'/state','--no-mirror'],{detached:true,stdio:['ignore',output.fd,output.fd],env:daemonEnv});
child.unref();await output.close();
await writeFile(base+'/daemon.pid',String(child.pid));
for(let attempt=0;;attempt++) {
 try {await access(base+'/state/daemon.lock');break;} catch(error) {if(attempt>=120) throw error;await new Promise(resolve=>setTimeout(resolve,500));}
}
const lock=JSON.parse(await readFile(base+'/state/daemon.lock','utf8'));
const socket=new WebSocket(`ws://127.0.0.1:${lock.port}`);
const waiting=[];
socket.addEventListener('message',event=>{
 let message;try{message=JSON.parse(event.data);}catch{return;}
 for (const pending of [...waiting]) if(pending.match(message)){waiting.splice(waiting.indexOf(pending),1);clearTimeout(pending.timer);pending.resolve(message);}
});
function request(command,match){return new Promise((resolve,reject)=>{const pending={match,resolve,timer:setTimeout(()=>reject(new Error('Timed out '+command.type)),15000)};waiting.push(pending);socket.send(JSON.stringify(command));});}
await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
socket.send(JSON.stringify({type:'client.hello',name:'Godot integration fixture',userId:'fixture-owner',protocolVersion:'0.1.0',token:lock.token}));
const info=await request({type:'daemon.info'},m=>m.type==='daemon.info.result');
const machineId=info.machineId;
if(!machineId) throw new Error('No machineId');
const project=await request({type:'project.add',machineId,path:base+'/games',requestId:'fixture-project'},m=>m.type==='project.lifecycle'&&m.requestId==='fixture-project');
const projectId=project.project.projectId;
await request({type:'machine.plugins.setEnabled',machineId,pluginId:'cadre.3d-previewer',enabled:true,requestId:'fixture-preview'},m=>m.type==='machine.plugins.result'&&m.requestId==='fixture-preview');
const enabled=await request({type:'machine.plugins.setEnabled',machineId,pluginId:'cadre.godot-play',enabled:true,requestId:'fixture-plugin'},m=>m.type==='machine.plugins.result'&&m.requestId==='fixture-plugin');
await writeFile(base+'/state/gui/settings.json',JSON.stringify({daemonUrl:`ws://127.0.0.1:${lock.port}`,name:'Godot integration',lastContextId:'local',themeMode:'dark',locale:'en',selectionMemory:{projects:{'local\n':projectId},sessions:{}},autoInstallUpdates:false}));
await writeFile(base+'/identity.json',JSON.stringify({machineId,projectId,scope:'project',workspacePath:base+'/games',port:lock.port,plugins:enabled.plugins?.map(p=>({id:p.manifest?.id,enabled:p.enabled}))},null,2));
console.log(JSON.stringify({machineId,projectId,scope:'project',port:lock.port}));
socket.close();
