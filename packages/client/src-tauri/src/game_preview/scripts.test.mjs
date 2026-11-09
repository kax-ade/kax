import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const observer = readFileSync(new URL('./contract.js', import.meta.url), 'utf8');
const input = readFileSync(new URL('./input.js', import.meta.url), 'utf8');
const document = {readyState:'complete', querySelectorAll:()=>[{width:320,height:240}], body:{textContent:'Play',getBoundingClientRect:()=>({width:320,height:240})},createTreeWalker:()=>{const nodes=[{nodeType:1,nodeName:'CANVAS',width:320,height:240},{nodeType:3,nodeValue:'Play'}];return {nextNode:()=>nodes.shift()??null}}};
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
test('observation bounds DOM traversal without materializing all canvases or body text',()=>{
  let visited=0;
  const boundedDocument={...document,
    querySelectorAll:()=>{throw Error('unbounded canvas scan')},
    body:{get textContent(){throw Error('unbounded body text')},getBoundingClientRect:()=>({width:320,height:240})},
    createTreeWalker:()=>({nextNode:()=>{visited++;return {nodeType:3,nodeValue:' '.repeat(8192)}}}),
  };
  const result=JSON.parse(runInNewContext(observer,{window:{},document:boundedDocument}));
  assert.equal(result.contract,'unavailable');
  assert.equal(result.hasContent,false);
  assert.ok(visited<=1024);
});
test('array state cannot bypass recursive validation with a custom map method',()=>{
  const state=[0];Object.defineProperty(state,'map',{value:()=> 'x'.repeat(4097)});
  assert.deepEqual(observe({version:1,ready:true,state:()=>state}).state,[0]);
});
