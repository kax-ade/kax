import { validateBoards, BOARD_PATHS } from '../../../../plugins/game-design/runtime-boards.mjs';
import { requirePluginHostRuntime, setPluginHostRuntime } from '../plugins/hostRuntime.js';
import type { Snapshot } from '@cadre/game-design-plugin/model';
export type GameDesignFixture={snapshot:Snapshot;writes:string[];files:Record<string,string>};
declare global {interface Window{__gameDesignFixture?:GameDesignFixture}}
/** Product frame and host bridge; the daemon and project disk are explicitly replaced here. */
export function installGameDesignFixture(){
 const previous=requirePluginHostRuntime(),notes='A garden design.\n\n## Overview\n\nGrow a rooftop garden by collecting rain.\n\n## Rules\n\nKeep project-owned build instructions.\n';
 const snapshot:Snapshot={game:'',manifestVersion:'manifest-1',manifest:{id:'rain-garden',title:'Rooftop rain garden',names:{en:'Rooftop rain garden','zh-CN':'屋顶雨园'},design:{version:1,genre:'Quiet strategy',artStyle:'Paper-cut rooftops, warm greens, soft rain.',languages:['en','zh-CN'],leaderboards:[{id:'harvest',names:{en:'Harvest'},order:'higher',aggregation:'run',min:0,max:1000}]},references:[]},notes:{path:'NOTES.md',text:notes,version:'notes-1',sections:[{title:'Overview',text:'\nGrow a rooftop garden by collecting rain.\n\n',duplicate:false},{title:'Rules',text:'\nKeep project-owned build instructions.\n',duplicate:false}],suggested:['Overview','Gameplay','Content','Things','Values','Art','Sound','Interface','Decisions']},values:{path:'data/values.json',text:'{\n  "rainPerMinute": 12,\n  "seedCost": 3,\n  "startingSeeds": 5\n}\n',version:'values-1'},uploads:[]};
 const state:GameDesignFixture={snapshot,writes:[],files:{'NOTES.md':notes,'CLAUDE.md':'Project-owned instructions.','AGENTS.md':'Keep build commands.','data/values.json':snapshot.values.text}};window.__gameDesignFixture=state;let revision=1;
 const persist=()=>{snapshot.manifestVersion=`manifest-${++revision}`;state.files['.cadre-game.json']=JSON.stringify(snapshot.manifest);};persist();
 setPluginHostRuntime({...previous,async call(identity,method,params){
  if(identity.pluginId!=='cadre.game-design')return previous.call(identity,method,params);
  const input=(params??{}) as Record<string,unknown>;
  try{
   if(input.game && input.game!=='games/rain')throw new Error('This folder has no .cadre-game.json.');
   if(method==='image.read'){const base64=state.files[String(input.path)];if(!base64)throw new Error('Image unavailable.');return {ok:true,value:{base64,offset:0,total:atob(base64).length,version:String(input.path),mime:'image/png'}};}
   const boardsRead=()=>({gameId:snapshot.manifest.id,files:BOARD_PATHS.map(path=>({path,text:state.files[path]??null,version:state.files[path]??null})),activePath:BOARD_PATHS.find(path=>state.files[path]!==undefined)??null});
   if(method==='boards.read')return {ok:true,value:boardsRead()};
   if(method==='boards.save'){
    const current=boardsRead(),expected=input.expectedFiles as {path:string;version:string|null}[];
    if(input.expectedGameId!==current.gameId||JSON.stringify(expected)!==JSON.stringify(current.files.map(({path,version})=>({path,version}))))throw new Error('A runtime board file changed on disk. Keep the draft and refresh.');
    if(!BOARD_PATHS.includes(String(input.path)))throw new Error('Unsupported runtime path.');const checked=validateBoards(String(input.text));if(checked.problem)throw new Error(checked.problem);
    state.files[String(input.path)]=String(input.text);state.writes.push(String(input.path));return {ok:true,value:boardsRead()};
   }
   if(method==='design.read')return {ok:true,value:structuredClone(snapshot)};
   if(method==='notes.save'){
    const section=snapshot.notes.sections.find(section=>section.title===input.title);if((section?.text??null)!==input.expected)throw new Error('This chapter changed on disk. Keep your draft and compare the latest text.');
    if(section){snapshot.notes.text=snapshot.notes.text.replace(section.text,String(input.text));section.text=String(input.text);}else{snapshot.notes.text+=`\n## ${String(input.title)}\n${String(input.text)}`;snapshot.notes.sections.push({title:String(input.title),text:String(input.text),duplicate:false});}
    state.files['NOTES.md']=snapshot.notes.text;state.writes.push('NOTES.md');
   }else if(method==='values.save'){
    if(input.expectedVersion!==snapshot.values.version)throw new Error('Values changed on disk.');JSON.parse(String(input.text));snapshot.values.text=String(input.text);snapshot.values.version=`values-${++revision}`;state.files['data/values.json']=snapshot.values.text;state.writes.push('data/values.json');
   }else{
    if(input.expectedVersion!==snapshot.manifestVersion)throw new Error('The game manifest changed on disk.');
    if(method==='metadata.save'){const patch=input.patch as Partial<Snapshot['manifest']>;snapshot.manifest={...snapshot.manifest,...patch,design:{...snapshot.manifest.design,...patch.design,version:1}};}
    else if(method==='image.attach'){
     const id=`image-${revision}`,image={id,path:`references/cadre-design/${id}.png`,mime:'image/png',caption:String(input.caption??'')};state.files[image.path]=String(input.base64);snapshot.uploads.push(image);if(input.kind==='cover')snapshot.manifest.cover=image;else snapshot.manifest.references.push(image);
    }else if(method==='references.edit'){
     if(input.action==='remove')snapshot.manifest.references=snapshot.manifest.references.filter(ref=>ref.id!==input.id);
     else if(input.action==='caption')snapshot.manifest.references.find(ref=>ref.id===input.id)!.caption=String(input.caption);
     else if(input.action==='order')snapshot.manifest.references=(input.ids as string[]).map(id=>snapshot.manifest.references.find(ref=>ref.id===id)!);
    }else throw new Error('This fixture does not implement this operation.');
    persist();state.writes.push('.cadre-game.json');
   }
   return {ok:true,value:structuredClone(snapshot)};
  }catch(error){return {ok:false,error:{code:'FIXTURE_REFUSAL',message:error instanceof Error?error.message:String(error)}};}
 }});
}
