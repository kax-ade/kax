import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { startDaemon, loopbackTokenOf, DAEMON_TEST_TIMEOUT_MS } from './test-support/rust-daemon.js';
import { createEngine } from './engine/engine.js';
import { createSessionStore } from './store/store.js';
import { createController } from './store/controller.js';
import { selectLocalMachineId } from './store/context.js';
import { PluginClient, PLUGIN_CALL_FAILED_MESSAGE } from './plugins/pluginClient.js';
import type { CataloguePage } from '@cadre/game-design-plugin/catalogue-model';
it('routes the packaged catalogue through a real daemon with CAS, Final exclusion, import/trash and scoped reads', async () => {
 const daemon = await startDaemon({env:{CADRE_PLUGIN_ROOT:resolve('../../plugins')}}),engine=createEngine();let client:PluginClient|undefined;let controller:ReturnType<typeof createController>|undefined;
 try {
  const game=join(daemon.home,'game');await mkdir(join(game,'data'),{recursive:true});await mkdir(join(game,'assets'));execFileSync('git',['init','--quiet',game]);
  await writeFile(join(game,'.cadre-game.json'),JSON.stringify({version:1,id:'native-assets',title:'Native assets',engine:'web',notes:'NOTES.md',references:[],origin:{kind:'adopted'}}));
  await writeFile(join(game,'data/needs.json'),JSON.stringify({version:1,custom:{keep:true},needs:[{id:'hero',name:'Hero',kind:'image',file:'assets/hero.png',custom:7},{id:'music',name:'Music',final:true}]}));await writeFile(join(game,'assets/hero.png'),'png');await writeFile(join(game,'game.js'),'load("assets/hero.png")');
  const store=createSessionStore();store.getState().setDaemonUrl(daemon.url);controller=createController(store,engine,{loopbackToken:loopbackTokenOf});await controller.connect();const machineId=selectLocalMachineId(store.getState())??'local',project=await controller.addDaemonProject(machineId,game);await controller.setMachinePluginEnabled(machineId,'cadre.game-design',true);client=new PluginClient(engine);
  const identity={machineId,workspacePath:project.path,pluginId:'cadre.game-design',contributionId:'cadre.game-design.assets',instanceId:'native-assets'};
  const call=async<T>(method:string,params:unknown,contributionId=identity.contributionId):Promise<T>=>{const result=await client!.call<{ok:boolean;value:T;error?:{message?:string}}>({...identity,contributionId},method,params);expect(result.ok,result.error?.message).toBe(true);return result.value;};
  let page=await call<CataloguePage>('catalogue.read',{workspace:'/outside'});expect(page.gameId).toBe('native-assets');expect(page.rows[0]).toMatchObject({id:'hero',state:'made',final:false});expect(page.files[0]).toMatchObject({usage:'used',code:['game.js'],provenance:'untracked'});
  const draft=await call<{text:string;excludedFinal:string[]}>('catalogue.request',{expectedGameId:page.gameId,token:page.token,keys:['need:hero','need:music'],mode:'make'});expect(draft.excludedFinal).toEqual(['need:music']);expect(draft.text).toContain('"id": "hero"');expect(draft.text).not.toContain('"id": "music"');
  const patch={expectedGameId:page.gameId,source:'needs',id:'hero',expectedVersion:page.sources.needs.version,patch:{description:'Playable gardener'}};await call('catalogue.edit',patch);const saved=JSON.parse(await readFile(join(game,'data/needs.json'),'utf8'));expect(saved).toMatchObject({custom:{keep:true},needs:[{id:'hero',custom:7,description:'Playable gardener'},{id:'music',final:true}]});const stale=await client.call<{ok:boolean;error:{message:string}}>(identity,'catalogue.edit',patch);expect(stale).toMatchObject({ok:false,error:{message:expect.stringContaining('changed')}});
  page=await call<CataloguePage>('catalogue.read',{},'cadre.game-design.service');expect(page.rows[0]!.description).toBe('Playable gardener');await call('catalogue.baseline',{expectedGameId:page.gameId,expectedVersion:page.baselineVersion,expectedFiles:page.fileVersion});page=await call<CataloguePage>('catalogue.read',{});expect(page.files[0]!.provenance).toBe('unchanged');
  const upload=await call<{id:string}>('catalogue.import.begin',{expectedGameId:page.gameId,name:'new.png',size:3});await call('catalogue.import.chunk',{expectedGameId:page.gameId,id:upload.id,offset:0,base64:Buffer.from('new').toString('base64')});const file=await call<{path:string;version:string}>('catalogue.import.finish',{expectedGameId:page.gameId,id:upload.id});expect(await readFile(join(game,file.path),'utf8')).toBe('new');const trash=await call<{id:string}>('catalogue.trash',{expectedGameId:page.gameId,path:file.path,expectedVersion:file.version});await call('catalogue.restore',{expectedGameId:page.gameId,id:trash.id});expect(await readFile(join(game,file.path),'utf8')).toBe('new');
  const denied=await client.call<{ok:boolean;error:{message:string}}>(identity,'catalogue.read',{game:'../outside'});expect(denied.ok).toBe(false);await controller.setMachinePluginEnabled(machineId,'cadre.game-design',false);await expect(client.call(identity,'catalogue.read',{})).rejects.toThrow(PLUGIN_CALL_FAILED_MESSAGE);
 } finally {client?.dispose();controller?.dispose?.();await engine.disconnect();await daemon.stop();}
},DAEMON_TEST_TIMEOUT_MS);
