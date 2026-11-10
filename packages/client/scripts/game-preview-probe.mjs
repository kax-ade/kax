// Run only after building a fresh cadre CLI and the game_preview_probe example.
// The helper's own daemon is isolated from the interactive development pair.
import {mkdtemp, mkdir, writeFile, readFile, realpath, copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';
import {PROTOCOL_VERSION,DAEMON_INFO_REDACTED} from '@cadre/protocol';
import {startDaemon} from '../src/test-support/rust-daemon.ts';
// Match the daemon suites' ws implementation during teardown as well. Node 22's
// built-in socket re-enters its error handler when closing a refused connection
// after the deliberate daemon-loss check.
globalThis.WebSocket=WebSocket;
const binary=process.env.CADRE_TEST_BINARY;
const probe=process.env.CADRE_GAME_PREVIEW_PROBE_BINARY;
if(!binary||!probe)throw new Error('Provide freshly built CADRE_TEST_BINARY and CADRE_GAME_PREVIEW_PROBE_BINARY');
const mode=process.argv[2]??'baseline';
if(!['baseline','daemon-loss','window-close','live-controls','source-values','build-preview','console-flood','console-flood-requests','console-flood-child','console-flood-document-replace','native-hang','early-hang'].includes(mode))throw new Error('Unknown isolated native probe mode');
// The pinned-root policy independently checks the kernel path's grant. Use
// the canonical temp root rather than macOS's /var -> /private/var alias.
const base=await mkdtemp(join(await realpath(tmpdir()),'cadre-native-game-'));
const project=join(base,'project');
await mkdir(join(project,'dist'),{recursive:true});
await writeFile(join(project,'dist','index.html'),`<!doctype html><html><head><meta charset="utf-8"><title>Original Cadre fixture</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head><body><canvas></canvas><script>
const guardAtFirstScript=JSON.parse(window.__cadrePreviewGuard()).armed;
let count=0,navigationAttempt=false,ipcDenied=false,coreDenied=false;
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
function draw(){canvas.width=innerWidth;canvas.height=innerHeight;ctx.fillStyle=count?'#00c800':'#e00000';ctx.fillRect(0,0,canvas.width,canvas.height)}
addEventListener('resize',draw);draw();
const invoke=window.__TAURI_INTERNALS__?.invoke;
if(!invoke){ipcDenied=true;coreDenied=true}else{
 invoke('probe_secret',{}).then(()=>{ipcDenied=false},()=>{ipcDenied=true});
 invoke('plugin:window|is_fullscreen',{label:'main'}).then(()=>{coreDenied=false},()=>{coreDenied=true});
}
window.cadreGame={version:1,ready:true,state:()=>({count,navigationAttempt,guardAtFirstScript,rtcBlocked:typeof RTCPeerConnection==='undefined'&&typeof webkitRTCPeerConnection==='undefined',ipcDenied,coreDenied}),input(action){if(action.kind==='key'){count++;draw()}if(action.kind==='reset'){navigationAttempt=true;location.href='data:text/html,escaped'}}};
</script></body></html>`);
if(mode.startsWith('console-flood')||mode==='native-hang'||mode==='early-hang') {
 const source=await readFile(join(project,'dist','index.html'),'utf8');
 const trigger=mode==='console-flood-document-replace' ? "setTimeout(()=>{Document.prototype.open.call(document);document.write('<p>replacement</p>');document.close();setInterval(()=>{for(let i=0;i<20;i++)setTimeout(()=>{throw new Error('document replacement flood')},0)},20)},1800);" : mode==='console-flood-child' ? "setTimeout(()=>{const child=document.createElement('iframe');document.body.append(child);setTimeout(()=>{if(typeof child.contentWindow.__cadrePreviewGuard!=='function')throw Error('all-frame guard missing');setInterval(()=>{for(let i=0;i<1000;i++)child.contentWindow.console.error('child flood')},20)},250)},1800);" : mode.startsWith('console-flood') ? "setTimeout(()=>setInterval(()=>{for(let i=0;i<1000;i++)console.error('fixture flood')},20),1800);" : mode==='early-hang' ? "for(;;){}" : "setTimeout(()=>{for(;;){}},1800);";
 await writeFile(join(project,'dist','index.html'),source.replace('</script>',trigger+'</script>'));
}
if(mode==='live-controls'||mode==='source-values'){
 const assets=new URL('../../../plugins/game-preview/skills/live-controls/assets/',import.meta.url);
 await copyFile(new URL(mode==='source-values'?'source-sample.html':'sample.html',assets),join(project,'dist','index.html'));
 if(mode==='source-values'){await mkdir(join(project,'public','data'),{recursive:true});await copyFile(new URL('source-values.json',assets),join(project,'public','data','values.json'));}
 await copyFile(new URL('live-runtime.mjs',assets),join(project,'dist','live-runtime.mjs'));
}
if(mode==='build-preview'){
 const original=await readFile(join(project,'dist','index.html'),'utf8');
 const code=original.match(/<script>([\s\S]*?)<\/script>/)?.[1];
 if(!code)throw new Error('Missing original fixture source');
 await writeFile(join(project,'index.html'),original.replace(/<script>[\s\S]*?<\/script>/, '<script type="module" src="/main.ts"></script>'));
 await writeFile(join(project,'main.ts'),'const typedFixture: number = 42; if(typedFixture !== 42) throw new Error("TypeScript build failed");\n'+code);
 const vite=await realpath(fileURLToPath(new URL('../node_modules/vite/bin/vite.js',import.meta.url)));
 if(vite.includes("'"))throw new Error('Unsupported quoted fixture tool path');
 await writeFile(join(project,'package.json'),JSON.stringify({scripts:{build:`node '${vite}' build`}}));
 await writeFile(join(project,'vite.config.mjs'),"export default {base: './'};\n");
 // A valid old export ensures the proof distinguishes built output from Play.
 await writeFile(join(project,'dist','index.html'),'<h1>UNBUILT OLD EXPORT</h1>');
}
const daemon=await startDaemon({stateDir:join(base,'state')});
let socket,child,timeout;
try{
 socket=new WebSocket(daemon.url);await once(socket,'open');
 const events=[];socket.on('message',data=>events.push(JSON.parse(String(data))));
 socket.send(JSON.stringify({type:'client.hello',userId:'native-fixture-owner',name:'Isolated native fixture',protocolVersion:PROTOCOL_VERSION,token:daemon.token}));
 const wait=async predicate=>{const deadline=Date.now()+15000;while(Date.now()<deadline){const found=events.find(predicate);if(found)return found;await new Promise(done=>setTimeout(done,20))}throw new Error('Isolated daemon answer timed out')};
 // Request the authenticated machine identity after the hello, without printing credentials.
 socket.send(JSON.stringify({type:'daemon.info'}));
 const info=await wait(event=>event.type==='daemon.info.result'&&event.machineId&&event.nonce&&event.nonce!==DAEMON_INFO_REDACTED);
 const machineId=info.machineId;
 const send=async(command,predicate)=>{const requestId=randomUUID();socket.send(JSON.stringify({...command,requestId}));const event=await wait(value=>(predicate?.(value)??value.requestId===requestId));if(event.type==='error'||event.type==='plugin.error')throw new Error(`Isolated ${command.type} refused: ${event.code??event.message}`);return event};
 await send({type:'project.add',machineId,path:project},event=>event.type==='project.lifecycle'&&event.change==='added'&&event.project?.path===project);
 const enabled=await send({type:'machine.plugins.setEnabled',machineId,pluginId:'cadre.game-preview',enabled:true});
 if(!enabled.plugins?.some(p=>p.manifest.id==='cadre.game-preview'&&p.enabled))throw new Error('Native player plugin was not enabled');
 const identity={pluginId:'cadre.game-preview',contributionId:'cadre.game-preview.service',instanceId:'native-fixture-tab',context:{machineId,workspacePath:project}};
 const editorIdentity={...identity,contributionId:'cadre.game-preview.editor'};
 const started=await send({type:'plugin.call',...(mode==='build-preview'?editorIdentity:identity),method:mode==='build-preview'?'build.prepare':'run.start',params:{directory:'dist',entry:'index.html'}});
 if(JSON.stringify(started.result).includes('127.0.0.1:'))throw new Error('Public start disclosed its bearer URL');
 if(started.result?.ok!==true||!(mode==='build-preview'?started.result.value?.token:started.result.value?.run?.id))throw new Error(`Public start failed: ${JSON.stringify(started.result??started)}`);
 let runId=mode==='build-preview'?started.result.value.token:started.result.value.run.id;
 child=spawn(resolve(probe),[],{env:{...process.env,CADRE_CONFIG_DIR:daemon.stateDir,CADRE_GAME_PROBE_MACHINE:machineId,CADRE_GAME_PROBE_PROJECT:project,CADRE_GAME_PROBE_RUN:runId,CADRE_GAME_PROBE_MODE:mode,CADRE_GAME_PROBE_OUTPUT:join(base,'game')},stdio:['ignore','pipe','pipe']});
 const childExit=once(child,'exit').then(result=>({result}),error=>({error}));
 timeout=setTimeout(()=>child.kill('SIGTERM'),45000);
 let transcript='',stopped=false;
 for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{
  const value=String(chunk);transcript+=value;process.stdout.write(value);
  if(mode==='daemon-loss'&&!stopped&&transcript.includes('NATIVE_GAME_READY')){stopped=true;void readFile(join(daemon.stateDir,'daemon.lock'),'utf8').then(text=>{
   const lock=JSON.parse(text);if(lock.token!==daemon.token||!Number.isInteger(lock.pid))throw new Error('Isolated daemon lock changed');
   process.kill(lock.pid,'SIGKILL');
  })}
 });
 if(mode==='build-preview'){
  const deadline=Date.now()+20000;let ready;
  while(Date.now()<deadline){
   if(child.exitCode!==null||child.signalCode!==null)throw new Error('Native probe exited before build publication');
   try{await readFile(join(base,'game-build-start.json'));}catch{await new Promise(done=>setTimeout(done,30));continue;}
   const status=await send({type:'plugin.call',...editorIdentity,method:'build.poll',params:{buildId:runId}});
   const build=status.result?.value?.build;
   if(['failed','cancelled','uncertain'].includes(build?.state))throw new Error(`Build did not succeed: ${JSON.stringify(build)}`);
   if(build?.state==='ready'){ready=build;break;}
   await new Promise(done=>setTimeout(done,30));
  }
  if(!ready)throw new Error('Build did not become ready');
  await writeFile(join(base,'build-terminal.json'),JSON.stringify(ready,null,2));
  if(!(await readFile(join(project,'dist','index.html'),'utf8')).includes('assets/'))throw new Error('Native build did not produce Vite output');
  const finished=await send({type:'plugin.call',...editorIdentity,method:'build.finish',params:{buildId:runId,replaceRunId:null}});
  if(finished.result?.ok!==true||!finished.result.value?.run?.id)throw new Error(`Build finish failed: ${JSON.stringify(finished.result)}`);
  runId=finished.result.value.run.id;
  await writeFile(join(base,'game-build-run.json'),JSON.stringify(finished.result.value));
 }
 const outcome=await childExit;clearTimeout(timeout);
 if(outcome.error)throw outcome.error;
 const [code,signal]=outcome.result;
 await writeFile(join(base,'probe.log'),transcript);
 if(code!==0||signal||!transcript.includes('NATIVE_GAME_PASS'))throw new Error(`Native fixture failed code=${code} signal=${signal}; evidence ${base}`);
 if(mode!=='daemon-loss'){
  const deadline=Date.now()+5000;
  for(;;){
   const status=await send({type:'plugin.call',...identity,method:'run.poll',params:{runId}});
   if(status.result?.value?.run?.state==='stopped')break;
   if(Date.now()>=deadline)throw new Error('Native detach did not stop the real daemon listener');
   await new Promise(done=>setTimeout(done,20));
  }
 }
 // Keep the tiny isolated fixture and PNGs as concrete review artifacts.
 console.log(`NATIVE_GAME_EVIDENCE ${base}`);
}catch(error){if(child&&child.exitCode===null)child.kill('SIGTERM');throw error}
finally{clearTimeout(timeout);socket?.close();await daemon.stop()}
