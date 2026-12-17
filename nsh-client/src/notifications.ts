import { computed, effect, untracked } from "nsh";
import { createNotificationFeed, type NotificationEvent, type NotificationRequest } from "../../packages/client/src/notifications/notificationFeed";
import { notificationCatalog } from "./locale";
import type { AppSettings, SessionSummary } from "./types";

interface Host {
  canShow?(background:boolean):boolean;
  show(request:NotificationRequest,onlyInBackground:boolean):Promise<void>;
  close(id:string):void;
  focus():void;
}

export function shouldNotify(background:boolean,state?:{focused:boolean;visible:boolean;minimized:boolean}|null) {
  return !background || !state?.focused || !state.visible || state.minimized;
}

// Keep separate high-water marks, timers and click targets for each machine.
// A session id alone is neither an account nor an unambiguous destination.
export function createAlerts(options:{
  settings:()=>AppSettings;
  roster:()=>SessionSummary[];
  context:(s:SessionSummary)=>string;
  online:(s:SessionSummary)=>boolean;
  title:(s:SessionSummary)=>string;
  viewer:(s:SessionSummary)=>string;
  select:(id:string)=>void;
  activity:(s:SessionSummary,request:NotificationRequest)=>void;
}) {
  let host:Host|undefined;
  let serial=0;
  const prefix="kax-"+Date.now()+"-";
  const targets=new Map<string,{open:()=>void;context:string;pending?:string}>();
  const scopes=computed(()=>{
    const groups=new Map<string,Map<string,SessionSummary>>();
    for(const s of options.roster()) {
      if(s.automated || s.parentSessionId!==undefined || !options.online(s)) continue;
      const context=options.context(s);
      const sessions=groups.get(context)??new Map<string,SessionSummary>();
      sessions.set(s.sessionId,s);
      groups.set(context,sessions);
    }
    return groups;
  });
  function close(id:string) {
    targets.delete(id);
    host?.close(id);
  }
  function start(contextId:string) {
    const lookup=(id:string)=>scopes().get(contextId)?.get(id);
    let receive!:(event:NotificationEvent)=>void;
    let setting!:(state:{stallMinutes:number})=>void;
    let activate!:(id:string)=>void;
    let viewer="";
    const dispose=createNotificationFeed<SessionSummary>({
      store:{
        getState:()=>({
          active:{contextId},sessions:{get:lookup},
          notificationMode:options.settings().notificationMode,
          notifyBackgroundTasks:options.settings().notifyBackgroundTasks,
          stallMinutes:options.settings().stallMinutes,
        }),
        subscribe(fn){setting=fn;return ()=>{};},
      },
      engine:{
        status:()=>"connected",
        onEvent(fn){receive=fn;return ()=>{};},
      },
      viewer:()=>viewer,
      title:options.title,
      t(key,values) {
        const catalog=notificationCatalog(options.settings().locale);
        const text=catalog[key.slice("notifications.".length) as keyof typeof catalog];
        return text.replace(/{{(\w+)}}/g,(_,name)=>String(values?.[name]??""));
      },
      eligible:target=>!!lookup(target.sessionId),
      canShow:background=>!!host && (host.canShow?.(background)??true),
      navigate(target){options.select(target.sessionId);host?.focus();},
      onNotification(request,target) {
        const current=lookup(target.sessionId);
        if(!current)return;
        // Waiting cards already come from the transcript and disappear on settlement.
        if(request.kind!=="approval" && request.kind!=="question")options.activity(current,request);
      },
      sink:{
        onActivated(fn){activate=fn;return ()=>{};},
        async show(request,background,target,source) {
          if(!host || !target)return;
          const pending=source?.startsWith("request:")?JSON.stringify([target.sessionId,source]):undefined;
          const id=prefix+(++serial);
          targets.set(id,{context:contextId,open:()=>activate(request.id),pending});
          if(targets.size>200)close(targets.keys().next().value!);
          await host.show({...request,id},background);
        },
      },
    });
    return {dispose,setting,send(s:SessionSummary,event:NotificationEvent){
      viewer=options.viewer(s);
      if(event.type==="session.event" && ["permission_withdrawn","approval_resolved","question_answered"].includes(event.event.kind)){
        const request=(event.event.data as {requestId?:string}|undefined)?.requestId;
        if(request)for(const [id,target] of targets) {
          if(target.context===contextId && target.pending===JSON.stringify([s.sessionId,"request:"+request]))close(id);
        }
      }
      receive(event);
    }};
  }
  const feeds=new Map<string,ReturnType<typeof start>>();
  let disposed=false;
  function remove(context:string) {
    feeds.get(context)?.dispose();
    feeds.delete(context);
    for(const [id,target] of targets)if(target.context===context)close(id);
  }
  effect(()=>{
    if(disposed)return;
    const groups=scopes();
    const minutes=options.settings().stallMinutes;
    // Seed mentions when the machine becomes eligible. The first event may
    // arrive much later, and should not start another five-second silence.
    for(const key of groups.keys())if(!feeds.has(key))feeds.set(key,untracked(()=>start(key)));
    for(const [key,feed] of feeds) {
      if(!groups.has(key))remove(key);
      else feed.setting({stallMinutes:minutes});
    }
  });
  return {
    connect(next:Host){host=next;},
    press(id:string){targets.get(id)?.open();},
    dispose(){disposed=true;for(const context of feeds.keys())remove(context);host=undefined;},
    send(s:SessionSummary,event:NotificationEvent){
      if(disposed)return;
      const key=options.context(s);
      if(!scopes().get(key)?.has(s.sessionId))return;
      let feed=feeds.get(key);
      if(!feed){feed=untracked(()=>start(key));feeds.set(key,feed);}
      feed.send(s,event);
    },
  };
}
