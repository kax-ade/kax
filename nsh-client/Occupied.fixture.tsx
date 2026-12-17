import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { SessionColumn } from "./src/components/SessionColumn";
import { createKaxStore } from "./src/store";

mount(() => {
  let emit!: (raw:string) => void;
  const last = signal("Idle");
  const store = createKaxStore({
    onEvent(fn:typeof emit) { emit = fn; },
    refresh() { last.set("Checked"); },
    attachSession(id:string) {last.set("Opened "+id);},
    listDir:async()=>"{}",
    vcsStatus:async()=>"{}",
    branchSession() {last.set("Branched"); return "fork";},
    resumeSession() {last.set("Resume requested"); return "resume";},
    interruptSession() {last.set("Interrupted");},
    decidePermission(_id:string,req:string,decision:string,scope:string) {last.set([req,decision,scope].join(":"));},
    answerQuestion(_id:string,req:string,payload:string) {last.set(req+":"+payload);},
    takeoverSession(_id:string, kill:boolean) {
      last.set(kill ? "Forced" : "Asked");
      return "stop";
    },
  } as unknown as KaxClient, {onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.localProjects.set([{machineId:"local",projectId:"p",name:"Repo",path:"/repo"}]);
  store.selectedSessionId.set("chat");
  let seq = 0;
  function request(requestId:string,tool:string) {
    emit(JSON.stringify({type:"session.list.result",sessions:[
      {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",status:"running",lastSeq:seq}]}));
    emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,event:{kind:"permission_request",data:{requestId,tool}}}));
  }
  emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"chat",machineId:"local",state:"occupied",
    vendor:"codex",cwd:"/repo",lastSeq:0,occupant:{kind:"process",pid:123,processName:"Writer"}}]}));
  emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,ts:new Date().toISOString(),
    event:{kind:"status",data:{phase:"session_metadata",model:"recorded-model",reasoningEffort:"high",approvalPolicy:"on-request"}}}));
  return <View class="flex-1">
    <View class="flex-row gap-2">
      <Button testID="mirror-claude" onPress={()=>{
        emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"outside",machineId:"local",state:"occupied",
          vendor:"claude",cwd:"/repo",model:"active",pendingModel:"later",lastSeq:0,occupant:{kind:"unnamed"}}]}));
        store.selectedSessionId.set("outside");
      }}><Text>Mirror</Text></Button>
      <Button testID="mirror-policy" onPress={()=>emit(JSON.stringify({type:"session.event",sessionId:"outside",
        seq:1,ts:new Date().toISOString(),event:{kind:"status",data:{phase:"session_metadata",permissionMode:"bypassPermissions"}}}))}>
        <Text>Policy</Text>
      </Button>
      <Button testID="work" onPress={()=>{
        emit(JSON.stringify({type:"session.list.result",sessions:[
          {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",status:"running",lastSeq:seq}]}));
        emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,ts:new Date().toISOString(),
          event:{kind:"state_update",data:{state:"running"}}}));
      }}><Text>Work</Text></Button>
      <Button testID="observe" onPress={()=>emit(JSON.stringify({type:"presence",sessionId:"chat",viewers:[{userId:"local-nsh",role:"observer"}]}))}><Text>Observe</Text></Button>
      <Button testID="write" onPress={()=>emit(JSON.stringify({type:"presence",sessionId:"chat",viewers:[]}))}><Text>Write</Text></Button>
    </View>
    <Button testID="ask" onPress={()=>{
      request("one","Read");
      const options = [{id:"a",label:"Alpha"},{id:"b",label:"Beta"}];
      emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,event:{kind:"agent_question",
        data:{requestId:"q",vendorTool:"Ask",allowNotes:true,questions:[
          {id:"target",prompt:"Which platform?",kind:"select",options},
          {id:"extras",prompt:"Include extras?",kind:"multi_select",options,allowOther:true},
          {id:"unknown",prompt:"Unknown",kind:"future",options},
        ]}}}));
    }}><Text>Ask</Text></Button>
    <Button testID="request-one" onPress={()=>request("one","Read")}><Text>Request one</Text></Button>
    <Button testID="request-two" onPress={()=>request("two","Edit")}><Text>Request two</Text></Button>
    <Button testID="withdraw-two" onPress={()=>emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,
      event:{kind:"permission_withdrawn",data:{requestId:"two",reason:"Deadline passed"}}}))}><Text>Withdraw</Text></Button>
    <Button testID="origin" onPress={()=>emit(JSON.stringify({type:"session.list.result",sessions:[
      {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0,
        branchedFrom:{sessionId:"original",machineId:"local",title:"Original",vendor:"claude",method:"seeded",truncated:true}},
      {sessionId:"original",machineId:"local",vendor:"claude",cwd:"/repo",state:"dead",lastSeq:0}]}))}>
      <Text>Origin</Text>
    </Button>
    <Button testID="suspend" onPress={()=>emit(JSON.stringify({type:"session.list.result",sessions:[
      {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"dead",lastSeq:0,
        suspension:{reason:"provider-switched",requestId:"one",targetVendor:"claude",at:"2026-01-01T00:00:00Z"}}]}))}>
      <Text>Suspend</Text>
    </Button>
    <Button testID="refuse" onPress={() => emit(JSON.stringify({type:"session.event",sessionId:"chat",requestId:"stop",
      event:{kind:"error",data:{message:"Failed",takeover:"stopFailed"}}}))}><Text>Refuse</Text></Button>
    <Text>{last()}</Text>
    <SessionColumn store={store} />
  </View>;
});
