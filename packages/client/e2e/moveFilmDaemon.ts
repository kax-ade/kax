import {mkdtempSync,mkdirSync,writeFileSync,rmSync}from'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';import{fileURLToPath}from'node:url';import{randomUUID}from'node:crypto';
import {startDaemon,control,type DaemonControl,type RunningDaemon}from'../src/test-support/rust-daemon.js';
// @ts-expect-error Procedural CC0 fixture is test-only JavaScript.
import {writeFilmGame}from'../../../plugins/game-design/film-test-fixture.mjs';
export async function nativeFilmFixture(){
 const root=mkdtempSync(join(tmpdir(),'cadre-native-film-browser-')),state=join(root,'state'),game=join(root,'game');mkdirSync(state);writeFilmGame(game);
 writeFileSync(join(state,'plugins.json'),JSON.stringify({enabled:['cadre.game-design']}));writeFileSync(join(state,'config.json'),JSON.stringify({node:{path:process.execPath}}));
 let daemon:RunningDaemon|undefined,wire:DaemonControl|undefined;
 try{
  daemon=await startDaemon({stateDir:state,env:{CADRE_PLUGIN_ROOT:fileURLToPath(new URL('../../../plugins/',import.meta.url))}});wire=await control(daemon.url,'film-browser','Film browser');
  wire.send({type:'project.add',machineId:'local',path:game,requestId:randomUUID()});await daemon.waitFor(()=>wire!.events().some(e=>e.type==='project.lifecycle'&&e.change==='added'&&(e.project as {path?:string})?.path===game),'native film project grant');
  const call=async(method:string,params:Record<string,unknown>)=>{const requestId=randomUUID();wire!.send({type:'plugin.call',pluginId:'cadre.game-design',contributionId:'cadre.game-design.assets',context:{machineId:'local',workspacePath:game},instanceId:'native-film-test',method,params,requestId});await daemon!.waitFor(()=>wire!.events().some(e=>e.requestId===requestId&&['plugin.result','plugin.error'].includes(String(e.type))),`native film ${method}`,20000);const event=wire!.events().find(e=>e.requestId===requestId&&['plugin.result','plugin.error'].includes(String(e.type)))!;return event.type==='plugin.error'?{ok:false,error:{message:event.message}}:event.result;};
  return{root,game,state,daemon,call,async dispose(){wire?.close();await daemon?.stop();rmSync(root,{recursive:true,force:true});}};
 }catch(error){wire?.close();await daemon?.stop();rmSync(root,{recursive:true,force:true});throw error;}
}
