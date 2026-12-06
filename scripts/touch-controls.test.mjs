import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {absentPluginsNotice,bundledPluginsMode} from './check-plugins-submodule.mjs';
const require=createRequire(new URL('../packages/client/package.json',import.meta.url));
const {JSDOM}=require('jsdom');
const repoRoot=fileURLToPath(new URL('..',import.meta.url));
const pluginsPresent=bundledPluginsMode(repoRoot)==='present';
const runtimeUrl=new URL('../plugins/game-export/native/src/touch_controls/runtime.js',import.meta.url);
const runtime=pluginsPresent ? readFileSync(runtimeUrl,'utf8') : '';
const opts=pluginsPresent ? {} : {skip:absentPluginsNotice('touch-controls runtime tests are skipped')};
function fixture(layout={stick:['KeyW','KeyD','KeyS','KeyA'],buttons:[{id:'jump',key:'Space',labels:['Jump','跳','跳ぶ'],hidden:false},{id:'also',key:'Space',labels:['Also','也','同じ'],hidden:false}]},coarse=true){
  const dom=new JSDOM('<!doctype html><body><canvas></canvas></body>',{pretendToBeVisual:true,runScripts:'outside-only',url:'https://game.test/?lang=ja'});
  const w=dom.window,events=[],captures=new Set();let mediaChange;
  w.matchMedia=()=>({matches:coarse,addEventListener(_,f){mediaChange=f;}});
  w.HTMLElement.prototype.setPointerCapture=id=>captures.add(id);w.HTMLElement.prototype.releasePointerCapture=id=>captures.delete(id);
  w.HTMLCanvasElement.prototype.getBoundingClientRect=()=>({width:400,height:300});
  w.addEventListener('keydown',e=>events.push(['down',e.code,e.key,e.keyCode,e.target.tagName]));w.addEventListener('keyup',e=>events.push(['up',e.code,e.key,e.keyCode,e.target.tagName]));
  w.eval(`(()=>{const layout=${JSON.stringify(layout)};${runtime}\n})()`);
  const root=w.document.querySelector('[data-cadre-touch-pad]').shadowRoot;
  const element=id=>root.querySelector(`[data-touch-id="${id}"]`);
  const pointer=(type,id,which='jump',extra={})=>{const e=new w.Event(type,{bubbles:true,cancelable:true});Object.assign(e,{pointerId:id,pointerType:'touch',clientX:0,clientY:0,...extra});element(which).dispatchEvent(e);};
  return {dom,w,events,captures,element,pointer,mediaChange};
}
test('shared-key touch fingers dispatch first down and final up to the canvas and bubble',opts,()=>{
  const f=fixture();f.pointer('pointerdown',1);f.pointer('pointerdown',2,'also');assert.deepEqual(f.events,[['down','Space',' ',32,'CANVAS']]);f.pointer('pointerup',1);assert.equal(f.events.length,1);f.pointer('pointerup',2,'also');assert.deepEqual(f.events[1],['up','Space',' ',32,'CANVAS']);assert.equal(f.captures.size,0);f.dom.window.close();
});
test('cancel, lost capture, blur, resize, visibility, media change and hiding release held keys',opts,()=>{
  for(const stop of ['pointercancel','lostpointercapture','blur','resize','visibilitychange','media','hide']){
    const f=fixture();f.pointer('pointerdown',1);
    if(['pointercancel','lostpointercapture'].includes(stop))f.pointer(stop,1);
    else if(stop==='hide')assert.equal(f.w.cadreTouch.show('jump',false),true);
    else if(stop==='media')f.mediaChange();
    else (stop==='visibilitychange'?f.w.document:f.w).dispatchEvent(new f.w.Event(stop));
    assert.deepEqual(f.events.map(e=>e.slice(0,2)),[['down','Space'],['up','Space']],stop);assert.equal(f.captures.size,0);f.dom.window.close();
  }
});
test('diagonal stick changes direction and releases without duplicate shared-key presses',opts,()=>{
  const f=fixture();f.element('stick').getBoundingClientRect=()=>({left:0,top:0,width:100,height:100});
  f.pointer('pointerdown',3,'stick',{clientX:90,clientY:10});assert.deepEqual(f.events.map(e=>e[1]),['KeyW','KeyD']);
  f.pointer('pointermove',3,'stick',{clientX:50,clientY:50});assert.equal(f.events.filter(e=>e[0]==='up').length,2);
  f.pointer('pointermove',3,'stick',{clientX:0,clientY:50});assert.equal(f.events.at(-1)[1],'KeyA');f.pointer('pointerup',3,'stick');assert.equal(f.events.at(-1)[0],'up');f.dom.window.close();
});
test('fine pointers and non-touch input never activate controls; localized labels are inert text',opts,()=>{
  const f=fixture(undefined,false);f.pointer('pointerdown',1);assert.equal(f.events.length,0);assert.equal(f.element('jump').textContent,'跳ぶ');assert.equal(f.element('jump').getAttribute('aria-label'),'跳ぶ');f.dom.window.close();
  const g=fixture();g.pointer('pointerdown',1,'jump',{pointerType:'mouse'});assert.equal(g.events.length,0);assert.equal(g.w.cadreTouch.show('missing'),false);g.dom.window.close();
});
test('hidden controls require explicit show; detached key targets still release to the game window',opts,()=>{
  const f=fixture({stick:null,buttons:[{id:'jump',key:'Space',labels:['<script>bad','bad','bad'],hidden:true}]});f.pointer('pointerdown',1);assert.equal(f.events.length,0);f.w.cadreTouch.show('jump',true);f.pointer('pointerdown',1);f.w.document.querySelector('canvas').remove();f.pointer('pointerup',1);assert.equal(f.events.at(-1)[0],'up');assert.equal(f.element('jump').querySelector('script'),null);f.dom.window.close();
});
test('game callbacks may release all or hide the stick during diagonal key dispatch',opts,()=>{
  for(const action of ['all','hide']){
    const f=fixture();f.element('stick').getBoundingClientRect=()=>({left:0,top:0,width:100,height:100});
    f.w.addEventListener('keydown',()=>action==='all'?f.w.cadreTouch.releaseAll():f.w.cadreTouch.show('stick',false),{once:true});
    f.pointer('pointerdown',3,'stick',{clientX:90,clientY:10});
    f.w.cadreTouch.releaseAll();
    const held=new Set();for(const [type,code]of f.events){if(type==='down')held.add(code);else held.delete(code);}
    assert.equal(held.size,0,action);f.dom.window.close();
  }
});
test('detached pad capture loss on the document releases keys before finger lift',opts,()=>{
  const f=fixture();f.pointer('pointerdown',1);f.w.document.querySelector('[data-cadre-touch-pad]').remove();
  const e=new f.w.Event('lostpointercapture',{bubbles:true});Object.assign(e,{pointerId:1});f.w.document.dispatchEvent(e);
  assert.deepEqual(f.events.map(e=>e.slice(0,2)),[['down','Space'],['up','Space']]);f.dom.window.close();
});
