import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const observer = readFileSync(new URL('./contract.js', import.meta.url), 'utf8');
const input = readFileSync(new URL('./input.js', import.meta.url), 'utf8');
const filmClock = readFileSync(new URL('./film-clock.js', import.meta.url), 'utf8');
const document = {readyState:'complete', querySelectorAll:()=>[{width:320,height:240}], body:{textContent:'Play',getBoundingClientRect:()=>({width:320,height:240})}};
const observe = game => JSON.parse(runInNewContext(observer, {window:{cadreGame:game},document}));
test('ordinary canvas games load without a fabricated contract or ready verdict', () => {
  assert.deepEqual(observe(undefined),{schemaVersion:1,navigation:'complete',hasCanvas:true,hasContent:true,contract:'unavailable',gameReady:null,state:null});
});
test('observations canonically copy JSON and preserve untrusted false readiness', () => {
  const result = observe({version:1,ready:false,state:()=>({z:12,a:{score:5},b:[true,null,'hi']})});
  assert.equal(result.gameReady,false);
  assert.deepEqual(Object.keys(result.state),['a','b','z']);
  assert.deepEqual(result.state,{a:{score:5},b:[true,null,'hi'],z:12});
});
test('rejects invalid, cyclic, oversized, too deep and amplified game state', () => {
  const cycle={};cycle.self=cycle;
  let deep=0;for(let i=0;i<10;i++)deep={deep};
  const bad = [cycle,deep,Infinity,new Date(),new Map(),Promise.resolve(1),BigInt(1),undefined,()=>{},'s'.repeat(4097),Array(129).fill(0),Object.fromEntries(Array.from({length:129},(_,i)=>[i,i])),Array.from({length:100},()=>Array(11).fill(0)),Object.fromEntries(Array.from({length:20},(_,i)=>[i,'s'.repeat(4096)])),{['k'.repeat(257)]:0}];
  for(const value of bad) assert.match(observe({version:1,ready:true,state:()=>value}).error,/(?:INVALID_OR_LIMIT|STATE_LIMIT)/);
  assert.match(observe({version:1,ready:'true',state:()=>null}).error,/INVALID_OR_LIMIT/);
  assert.match(observe({version:1,ready:true,state:()=>{throw Error('private game text')}}).error,/INVALID_OR_LIMIT/);
});
test('input uses only the optional contract and does not return game exceptions',()=>{
  const delivered=[];
  const script=input.replace('__CADRE_ACTIONS__',JSON.stringify([{kind:'key',key:'ArrowLeft',pressed:true}]));
  assert.deepEqual(JSON.parse(runInNewContext(script,{window:{}})),{supported:false});
  assert.deepEqual(JSON.parse(runInNewContext(script,{window:{cadreGame:{version:1,input:a=>delivered.push(a)}}})),{supported:true,delivered:1,trusted:false});
  assert.equal(delivered[0].key,'ArrowLeft');
  assert.deepEqual(JSON.parse(runInNewContext(script,{window:{cadreGame:{version:1,input:()=>{throw Error('secret')}}}})),{error:'GAME_INPUT_FAILED'});
});
test('film clock reads the existing cooperative simulation without making replay claims',()=>{
  const probe = setup => JSON.parse(runInNewContext(`${setup};${filmClock}`));
  assert.deepEqual(probe('var window = {}'),{status:'unavailable'});
  const setup = 'var window={cadreGame:{version:1,controls:{version:1,describe(){return {simulation:{timeMs:50,tick:3,seed:7,startId:null,paused:false,faulted:false}}}}}}';
  assert.deepEqual(probe(setup),{status:'available',value:{source:'game-reported',timeMs:50,tick:3,seed:7,startId:null}});
  assert.equal(probe(setup.replace('paused:false','paused:true')).status,'paused');
  for (const bad of ['timeMs:NaN','timeMs:Infinity','timeMs:-1','timeMs:"50"']) assert.equal(probe(setup.replace('timeMs:50',bad)).status,'unavailable');
  assert.equal(probe(setup.replace('timeMs:50','get timeMs(){throw new Error("must not invoke accessor")}')).status,'unavailable');
  assert.equal(probe(setup.replace('faulted:false','faulted:true')).status,'unavailable');
  const accessor = setup.replace('var window=', 'var clockReads=0;var window=').replace('timeMs:50','get timeMs(){clockReads++;return 50}');
  const guarded = JSON.parse(runInNewContext(`${accessor};const answer=${filmClock};JSON.stringify({answer:JSON.parse(answer),reads:clockReads})`));
  assert.equal(guarded.answer.status,'unavailable');assert.equal(guarded.reads,0);
});
test('a rejected asynchronous cooperative descriptor stays unavailable without an unhandled rejection',async()=>{
  const result=JSON.parse(runInNewContext(`var window={cadreGame:{version:1,controls:{version:1,describe(){return Promise.reject(Error('async clock refused'))}}}};${filmClock}`));
  assert.equal(result.status,'unavailable');await new Promise(done=>setImmediate(done));
});
