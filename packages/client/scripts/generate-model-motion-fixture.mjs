// Reproduce real service-produced GLB bytes for the browser's explicitly doubled host seam.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fixtureHumanoid} from '../../../plugins/game-design/model-test-fixture.mjs';
import {encodeFrame} from '../../../plugins/game-design/cadre-ipc.mjs';
import {motionLibrary} from '../../../plugins/game-design/model-motion-library.mjs';
const root=mkdtempSync(join(tmpdir(),'cadre-model-motion-fixture-'));
async function call(op,params){
 const child=spawn(process.execPath,[new URL('../../../plugins/game-design/service.mjs',import.meta.url).pathname],{stdio:['pipe','pipe','pipe']});
 let bytes=Buffer.alloc(0);const timer=setTimeout(()=>child.kill(),5000);
 try{
  const reply=await new Promise((resolve,reject)=>{
   child.once('error',reject);child.once('exit',()=>reject(new Error('Service ended before replying.')));
   child.stdout.on('data',chunk=>{bytes=Buffer.concat([bytes,chunk]);if(bytes.length>=8&&bytes.length>=8+bytes.readUInt32BE(0)+bytes.readUInt32BE(4))resolve(JSON.parse(bytes.subarray(8,8+bytes.readUInt32BE(0))));});
   child.stdin.write(encodeFrame({id:'fixture',op,workspace:root,can_write:false,body:{params}}));
  });
  assert.ok(reply.ok,JSON.stringify(reply.err));return reply.ok.value;
 }finally{clearTimeout(timer);child.kill();}
}
try{
 mkdirSync(join(root,'assets'));mkdirSync(join(root,'data'));const target=await fixtureHumanoid();writeFileSync(join(root,'assets/humanoid.glb'),target);
 writeFileSync(join(root,'.cadre-game.json'),JSON.stringify({version:1,id:'motion-fixture',title:'Mannequin',engine:'web',notes:'NOTES.md',references:[]}));
 const things=JSON.stringify({things:[{id:'humanoid',kind:'model',name:'Mannequin',file:'assets/humanoid.glb'}]});writeFileSync(join(root,'data/things.json'),things);
 const info=await call('model.read',{path:'assets/humanoid.glb'}),library=await call('model.library',{path:info.path,expectedGameId:info.gameId,expectedVersion:info.version,query:'sword'});
 const preview=await call('model.preview',{mode:'library',path:info.path,expectedGameId:info.gameId,expectedVersion:info.version,expectedLibraryVersion:library.version,actions:['ual1-sword-attack','ual2-sword-aerial-combo-loop'],mapping:library.suggestedMapping,rootMotionScale:library.suggestedRootMotionScale});
 const singlePreview=await call('model.preview',{mode:'library',path:info.path,expectedGameId:info.gameId,expectedVersion:info.version,expectedLibraryVersion:library.version,actions:['ual1-sword-attack'],mapping:library.suggestedMapping,rootMotionScale:library.suggestedRootMotionScale});
 assert.equal(readFileSync(join(root,'data/things.json'),'utf8'),things);assert.deepEqual(readFileSync(join(root,'assets/humanoid.glb')),target);
 const fixture={generator:'node packages/client/scripts/generate-model-motion-fixture.mjs',service:'actual game-design model.preview IPC; browser host is explicitly doubled',license:'Quaternius CC0-1.0 skeleton/motions; independently authored mannequin',libraryVersion:motionLibrary().version,targetSHA256:createHash('sha256').update(target).digest('hex'),targetBase64:target.toString('base64'),info,library,preview,singlePreview};
 const text=JSON.stringify(fixture)+'\n',path=new URL('../src/scenarios/offlineMotionFixture.generated.json',import.meta.url);
 if(process.argv.includes('--check'))assert.equal(readFileSync(path,'utf8'),text,'Regenerate the offline motion fixture.');else writeFileSync(path,text);
 console.log(`${process.argv.includes('--check')?'Verified':'Generated'} ${text.length} fixture bytes, ${preview.size} preview GLB bytes, SHA-256 ${preview.sha256}`);
}finally{rmSync(root,{recursive:true,force:true});}
