import {readFileSync} from 'node:fs';
import {createContext, runInContext} from 'node:vm';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const script = readFileSync(new URL('./controls.js',import.meta.url),'utf8');
function fixture() {
  const context=createContext({TextEncoder});
  runInContext(`const structuredClone = value => JSON.parse(JSON.stringify(value)); const window = {};
    let calls=0,values={},state=0,saved={score:12};
    const d={version:1,schemaRevision:'schema-1',lastSequence:0,capabilities:{pause:true,rates:[1,2,4],starts:true,values:true,reset:true,clearRuntimeSaves:true},saveScope:{id:'sample',revision:'v1',label:'Sample saves'},simulation:{paused:false,rate:1,tick:0,timeMs:0,seed:7,startId:null,faulted:false,droppedMs:0},starts:[{id:'finish',label:'Near finish'}],values:[{id:'speed',label:'Speed',kind:'number',value:2,min:0,max:10,step:0.5},{id:'sound',label:'Sound',kind:'boolean',value:true},{id:'mode',label:'Mode',kind:'enum',value:'easy',options:['easy','hard']}],moments:[]};
    const live={describe:()=>structuredClone(d),getSave:()=>saved,apply(command){d.lastSequence=command.sequence;if(command.kind==='pause')d.simulation.paused=command.paused;if(command.kind==='rate')d.simulation.rate=command.rate;if(command.kind==='start'){state=100;d.simulation.startId=command.startId;d.simulation.seed=command.seed}if(command.kind==='reset'){state=0;d.simulation.startId=null;d.simulation.seed=command.seed;if(command.clearRuntimeSaves)saved=null}if(command.kind==='setValues')for(const change of command.changes){values[change.id]=change.value;d.values.find(item=>item.id===change.id).value=change.value}return {version:1,commandId:command.commandId,sequence:command.sequence,schemaRevision:command.schemaRevision,accepted:true,source:'game-reported'}}};
    window.cadreGame={version:1,controls:{version:1,describe:()=>live.describe(),apply:command=>{calls++;return live.apply(command)}}};`,context);
  const evaluate = request => JSON.parse(runInContext(script.replaceAll('__CADRE_CONTROL_REQUEST__',JSON.stringify(request)),context));
  const command = (kind,fields={},sequence=1) => evaluate({kind:'apply',command:{kind,commandId:`cmd-${sequence}`,sequence,schemaRevision:'schema-1',...fields}});
  return {context,evaluate,command,read:code=>runInContext(code,context)};
}
test('game code cannot substitute the submitted command identity for receipt validation',()=>{
  const {context,command}=fixture();
  runInContext("window.cadreGame.controls.apply=command=>{command.commandId='substituted';command.sequence=44;return live.apply(command)}",context);
  assert.equal(command('pause',{paused:true}).status,'unavailable');
});

test('Unicode descriptor budgets are measured in bytes before game-side effects',()=>{
  const {context,command,read}=fixture();
  runInContext("d.values=Array.from({length:64},(_,i)=>({id:'value-'+i,label:'雪'.repeat(160),kind:'enum',value:'one',options:['one','雪'.repeat(160)]}));",context);
  assert.equal(command('pause',{paused:true}).status,'unavailable');
  assert.equal(read('calls'),0);
});

test('an oversized post-apply descriptor reports unknown completion without claiming acceptance',()=>{
  const {context,command,read}=fixture();
  runInContext("window.cadreGame.controls.apply=command=>{const receipt=live.apply(command);d.values=Array.from({length:64},(_,i)=>({id:'value-'+i,label:'雪'.repeat(160),kind:'enum',value:'one',options:['one','雪'.repeat(160)]}));return receipt}",context);
  const answer=command('pause',{paused:true});
  assert.equal(answer.status,'unavailable');assert.match(answer.reason,/may have changed/);
  assert.equal(read('d.simulation.paused'),true);
});
test('unintegrated and malformed controls stay unavailable without affecting play',()=>{
  const {context,evaluate}=fixture();
  runInContext('window.cadreGame.controls = undefined',context);
  assert.equal(evaluate({kind:'describe'}).status,'unavailable');
});
test('source bindings are copied only for exact supported paths and SHA-256 versions',()=>{
  for (const binding of [{path:'data/values.json',version:'a'.repeat(64)},{path:'public/data/values.json',version:'0'.repeat(64)}]) {
    const {context,evaluate}=fixture();
    runInContext(`d.sourceValues=${JSON.stringify(binding)}`,context);
    assert.deepEqual(evaluate({kind:'describe'}).descriptor.sourceValues,binding);
  }
  for (const binding of [null,{path:'../values.json',version:'a'.repeat(64)},{path:'data/values.json',version:'A'.repeat(64)},{path:'data/values.json',version:'a'.repeat(64),extra:true}]) {
    const {context,evaluate}=fixture();
    runInContext(`d.sourceValues=${JSON.stringify(binding)}`,context);
    assert.equal(evaluate({kind:'describe'}).status,'unavailable');
  }
});
test('fixed scripts validate and dispatch all closed controls with tied receipts',()=>{
  const {evaluate,command,read}=fixture();
  assert.equal(evaluate({kind:'describe'}).descriptor.simulation.rate,1);
  assert.equal(command('pause',{paused:true}).descriptor.simulation.paused,true);
  assert.equal(command('rate',{rate:4},2).descriptor.simulation.rate,4);
  assert.equal(command('start',{startId:'finish',seed:42},3).descriptor.simulation.startId,'finish');
  assert.equal(read('state'),100);
  const changed=command('setValues',{changes:[{id:'speed',value:3.5},{id:'sound',value:false},{id:'mode',value:'hard'}]},4);
  assert.equal(changed.status,'applied');assert.equal(changed.receipt.source,'game-reported');
  assert.equal(read('values.speed'),3.5);
  assert.equal(command('reset',{seed:9,clearRuntimeSaves:false},5).status,'applied');
  assert.equal(read("live.getSave('progress').score"),12);
  assert.equal(command('reset',{seed:9,clearRuntimeSaves:true,saveScope:{id:'sample',revision:'v1'}},6).status,'applied');
  assert.equal(read("live.getSave('progress')"),null);
});
test('stale schemas, replays, save scope changes and invalid values never dispatch',()=>{
  const {command,read}=fixture();
  for (const [kind,fields] of [
    ['pause',{paused:'yes'}],['pause',{paused:true,script:'attack()'}],['pause',{paused:true,schemaRevision:'old'}],
    ['rate',{rate:8}],['start',{startId:'missing',seed:2}],['start',{startId:'finish',seed:-1}],
    ['reset',{seed:2,clearRuntimeSaves:true,saveScope:{id:'other',revision:'v1'}}],
    ['reset',{seed:2,clearRuntimeSaves:false,saveScope:{id:'sample',revision:'v1'}}],
    ['setValues',{changes:[{id:'speed',value:3.25}]}],['setValues',{changes:[{id:'speed',value:2},{id:'speed',value:3}]}],
    ['setValues',{changes:[{id:'unknown',value:true}]}],['setValues',{changes:[{id:'mode',value:'script'}]}],
  ]) assert.equal(command(kind,fields).status,'unavailable',JSON.stringify(fields));
  assert.equal(read('calls'),0);
  assert.equal(command('pause',{paused:true}).status,'applied');
  assert.equal(command('pause',{paused:false}).status,'unavailable');assert.equal(read('calls'),1);
});
test('malformed schema and asynchronous or forged receipts cannot publish acceptance',()=>{
  for (const mutation of [
    "window.cadreGame.controls.describe=()=>({...live.describe(),extra:true})",
    "window.cadreGame.controls.describe=()=>({...live.describe(),values:[{id:'speed',label:'Speed',kind:'number',value:2,min:0,max:10,step:0}]})",
    "window.cadreGame.controls.describe=()=>Promise.reject(Error('private text'))",
    "window.cadreGame.controls.apply=command=>({...live.apply(command),commandId:'forged'})",
    "window.cadreGame.controls.apply=()=>Promise.reject(Error('private text'))",
  ]) {
    const {context,command}=fixture();runInContext(mutation,context);
    const answer=command('pause',{paused:true});assert.equal(answer.status,'unavailable');assert.ok(!JSON.stringify(answer).includes('private text'));
  }
});
test('schema accessors are rejected without invocation or a side effect',()=>{
  const {context,evaluate,read}=fixture();
  runInContext("let getters=0;window.cadreGame.controls.describe=()=>{const d=live.describe();Object.defineProperty(d,'schemaRevision',{enumerable:true,get(){getters++;return 'schema-1'}});return d}",context);
  assert.equal(evaluate({kind:'describe'}).status,'unavailable');assert.equal(read('getters'),0);
});
test('negative zero refuses source snapshot before JSON serialization while temporary controls remain available',()=>{
  for(const key of ['value','min','max']) {
    const {context,evaluate}=fixture();
    runInContext(`window.cadreGame.controls.describe=()=>{const result=live.describe();result.values[0].${key}=-0;${key==='max'?'result.values[0].value=0;':''}return result}`,context);
    assert.equal(evaluate({kind:'describe'}).status,'available');
    const result=evaluate({kind:'sourceDescribe'});assert.equal(result.status,'unavailable');assert.match(result.reason,/negative zero/);
  }
});
