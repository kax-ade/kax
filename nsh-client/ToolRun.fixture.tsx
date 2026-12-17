import { batch, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { ReferenceColumn } from "./src/components/ReferenceColumn";
import type { KaxClient } from "kax-native";

mount(() => {
  let emit!: (raw:string) => void;
  let refreshes = 0;
  let copyCount = 0;
  let reads = 0;
  let movies = 0;
  let probes = 0;
  let showProfiles=false;
  let schedule = {mode:"interval",everySeconds:300};
  let prompt = "Check the build";
  function reportLoop(status:string) {
    push("loop",{source:"kax",status,prompt,schedule,fires:2,maxFires:5,setBy:"Alex"});
  }
  const childLog=signal("");
  const delegated=signal(false);
  const store = createKaxStore({
    attachSession(id:string){childLog.set("attach:"+id);},
    stopSubagent(id:string,child:string){childLog.set("stop:"+id+":"+child);},
    subagentAction(id:string,kind:string,child:string,text:string){childLog.set([kind,id,child,text].join(":"));},
    async vcsStatus(machine:string,root:string,ignored?:boolean) {
      if(machine!=="local" || root!=="/repo" || !ignored) throw Error("Unexpected checkout query");
      return JSON.stringify({root,available:true,files:[{path:"dist/",status:"ignored"},{path:"build.log",status:"ignored"},
        {path:".github/check.yml",status:"modified"}]});
    },
    statFile(machineId:string,path:string) {
      const requestId="stat-"+(++probes);
      const reply={type:"fs.stat.result",machineId,path,requestId,stat:{size:3,isDir:false}};
      setTimeout(()=>{
        emit(JSON.stringify({...reply,machineId:"other"}));
        emit(JSON.stringify(path.includes("absent")?{...reply,stat:undefined,error:"missing"}:reply));
      },5);
      return requestId;
    },
    readFile:async(_machine:string,path:string,image:boolean)=>{
      if (!image && path==="/repo/src/notes.txt") return JSON.stringify({content:"Attachment preview",bytes:18});
      if (image && path.startsWith("/repo/clips/")) return JSON.stringify({content:"AP+A",bytes:3});
      if (image && _machine==="local" && path==="/repo/out/my clip.mp4") {
        if (++movies===1) throw Error("fs.readFile timed out");
        return JSON.stringify({content:"AP+A",bytes:3});
      }
      if (!image || !["/repo/out.png","/repo/.kax/attachments/sample.png"].includes(path)) throw Error("Image routed to the wrong folder");
      return JSON.stringify({content:pixel,bytes:68});
    },
    recoveryId:()=>"fixture-rewind",
    readProviders:()=>{
      if (showProfiles) setTimeout(()=>emit(JSON.stringify({type:"machine.providers.result",requestId:"fixture-providers",
        providers:[{vendor:"codex",profiles:[{id:"cli",name:"CLI"},{id:"proxy",name:"Proxy",hasToken:true}]},
          {vendor:"gemini",profiles:[{id:"google",name:"Gemini Cloud",hasToken:true}]}]})),5);
      return "fixture-providers";
    },
    switchProfile(id:string,profile:string){childLog.set("profile:"+id+":"+profile);},
    rewindSession(raw:string) {
      const request=JSON.parse(raw);
      const recovery={at:request.at,seed:{text:"Already discussed: review the release notes."},
        prompt:{text:"Check the changelog",attachments:[]},
        followUps:[{text:"Then send a summary",attachments:[],name:"Alex"}],retainedQueueCount:0,
        filePreview:{state:"available",files:[{path:"docs/changes.md",change:"restore"},
          {path:"index.ts",change:"remove",conflict:"Modified after the checkpoint"}],omitted:1}};
      const outcome=request.action==="preview"?"preview":request.action==="apply"?"applied":"discarded";
      setTimeout(()=>emit(JSON.stringify({...request,type:"session.rewind.result",version:"v1",outcome,
        recovery:{...recovery,restoredFiles:request.fileSelection}})),5);
    },
    readTaskOutput(machineId:string,sessionId:string,taskId:string,offset?:number|null) {
      const requestId = "log-"+(++reads);
      const text = offset==null?"Building…":offset===11?"\nReady":offset===17?"!":"\nUnexpected poll";
      const reply = {type:"session.taskOutput.result",requestId,machineId,sessionId,taskId,
        text,offset:offset==null?11:offset===11?17:18,size:offset==null?11:18};
      setTimeout(()=>{
        emit(JSON.stringify({...reply,machineId:"another",text:"Wrong log"}));
        emit(JSON.stringify(reply));
      },10);
      return requestId;
    },
    keepCopy() {return "copy-"+(++copyCount);},
    setLoop(id:string,text:string,seconds:number) {
      if (id !== "fixture") return;
      prompt = text;
      schedule = {mode:"interval",everySeconds:seconds};
      reportLoop("active");
    },
    setLoopStatus(id:string,status:string) {if (id==="fixture") reportLoop(status);},
    sendInput(_id:string,text:string,_attachments:unknown,_steer:boolean,_mentions:string,effort:string|null) {
      store.workspaceNotice.set(text==="check effort"?"Sent: "+effort:text);
      return "sent";
    },
    onEvent(fn:typeof emit) {emit = fn;},
    renameSession(_id:string,name:string){childLog.set("renamed:"+name);return "rename";},
    rebindModel(_id:string,model:string) {store.workspaceNotice.set("Confirmed: "+model);},
    grantRole(_id:string,user:string,role:string) {store.workspaceNotice.set("Requested "+role+" for "+user);},
    contextControl(sessionId:string,action:string) {
      const requestId = "fixture-"+action;
      const failed = action === "quota" && ++refreshes > 1;
      setTimeout(()=>emit(JSON.stringify({type:"session.context.result",sessionId,requestId,ok:!failed,
        canCompact:true,canReadQuota:true,error:failed?"Provider offline":undefined,
        quota:action !== "quota" || failed ? undefined : {available:true,measuredAt:new Date().toISOString(),
          windows:[{id:"plan",minutes:300,usedPercent:42.25,resetsAt:new Date(Date.now()+3600000).toISOString()},
            {id:"seven_day_oauth_apps",minutes:10080,usedPercent:0}]}})),10);
      return requestId;
    },
  } as unknown as KaxClient);
  store.selectedSessionId.set("fixture");
  const pixel="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  void store.loadSettings();
  let roster = JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"fixture",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]});
  emit(roster);
  let seq = 0;
  function push(kind: string, data: Record<string, unknown>, ts = "") {
    emit(JSON.stringify({
      type: "session.event", sessionId: "fixture", seq: ++seq, ts, event: { kind, data },
    }));
    emit(roster);
  }
  push("tool_call", { id: "1", name: "Bash", input: { command: "git status" } });
  return (
    <View class="flex-1">
      <View class="flex-row flex-wrap gap-1">
      <Button testID="many-paths" onPress={()=>push("tool_result",{id:"1",output:Array.from({length:80},(_,i)=>"src/part"+i+".ts").join("\n")})}><Text>Results</Text></Button>
      <Button testID="paths" onPress={()=>push("tool_result",{id:"1",output:"  src/notes.txt:1  src/absent.ts\n  *literal* [link](https://example.org)"})}><Text>Paths</Text></Button>
      <Button testID="orphan" onPress={()=>push("tool_result",{id:"lost",output:"detail\r\n".repeat(20)+"final line\n"})}><Text>Orphan</Text></Button>
      <Button testID="empty-tool" onPress={()=>{push("user_message",{text:"Test"}); push("tool_call",{id:"empty",name:"ListResources",input:{}});}}><Text>Empty</Text></Button>
      <Button testID="connect" onPress={()=>store.connectionState.set("connected")}><Text>Connect</Text></Button>
      <Button testID="keyboard-demo" onPress={()=>{
        store.connectionState.set("connected");
        store.settings.update(s=>({...s,turnLockExperiment:true}));
        emit(roster.replace('"state":"alive"','"state":"alive","status":"running"'));
        emit(JSON.stringify({type:"turn",sessionId:"fixture",holder:{userId:"other",name:"Taylor"},
          expiresAt:new Date(Date.now()+62000).toISOString()}));
      }}><Text>Keyboard</Text></Button>
      <Button testID="attached" onPress={()=>push("user_message",{attachments:[
        {mediaType:"application/pdf",base64:"YQ==",size:1},
        {mediaType:"text/plain",path:"src/notes.txt"},
        {name:"loss.png",mediaType:"image/png",missing:"too-large"},
        {name:"bad.txt",mediaType:"text/plain",missing:"unknown",base64:"YQ=="},
      ]})}><Text>Files</Text></Button>
      <Button testID="two-pictures" onPress={()=>{
        store.connectionState.set("connected");
        for (const folder of ["before","after"])
          store.openImage(store.imageOwner(),"preview.png","data:image/png;base64,"+pixel,"/repo/"+folder+"/preview.png");
      }}><Text>Pictures</Text></Button>
      <Button testID="images" onPress={()=>{
        store.connectionState.set("connected");
        push("tool_result",{toolCallId:"1",output:"ready"});
        push("tool_call",{id:"media",name:"mcp__browser__capture",input:{}});
        push("tool_result",{toolCallId:"media",output:JSON.stringify([
          {type:"text",text:"Capture complete"},
          {type:"image",mimeType:"image/png",data:pixel},
          {type:"image",source:{type:"base64",media_type:"image/png",
            data:"iVBORw0KGgoAAAANSUhEUgAAACAAAAASCAYAAAA6yNxSAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAABkSURBVEhL7c7BDYAgEERR2qArS7EDS8fM9YsbGY1kEw7vQtjML7XubabCh7+tgLwB7dgu+OcJK4DDbyKGAzjYw5tIrgAO3eFdZChAONbDm0i+AOGgOy5WgHDYGRc74CsrYHrACQhC/HZ8EQZVAAAAAElFTkSuQmCC"}},
        ])});
        push("tool_call",{id:"gen",name:"image_generation",input:{}});
        push("tool_result",{toolCallId:"gen",output:"out.png"});
        push("state_update",{state:"idle"});
      }}><Text>Images</Text></Button>
      <Button testID="response-history" onPress={()=>batch(()=>{
        store.settings.update(s=>({...s,locale:"ja"}));
        push("user_message",{text:"First question"},"2026-10-10T10:00:00Z");
        push("status",{phase:"session_metadata",vendor:"codex",model:"old-model",reasoningEffort:"high"});
        push("assistant_text",{text:"Initial answer"},"2026-10-10T10:00:30Z");
        push("status",{phase:"turn/completed",detail:{turn:{status:"failed",durationMs:8000}}},"2026-10-10T10:00:45Z");
        push("binding_changed",{to:{vendor:"claude",model:"new-model"}});
        push("user_message",{text:"Second question"},"2026-10-10T10:01:00Z");
        push("assistant_text",{text:"Second answer"},"2026-10-10T10:01:03Z");
        push("status",{phase:"turn_aborted",durationMs:3000},"2026-10-10T10:01:03Z");
      })}><Text>Responses</Text></Button>
      <Button testID="late-title" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"repo",machineId:"local",name:"Repo",path:"/repo"}]}));
        setTimeout(()=>push("user_message",{text:"Delayed prompt"}),400);
      }}><Text>Title</Text></Button>
      <Button testID="later-text" onPress={()=>setTimeout(()=>push("assistant_text",{text:"More details"}),1500)}>
        <Text>Later</Text>
      </Button>
      <Button testID="gallery" onPress={()=>{
        store.connectionState.set("connected");
        push("user_message",{text:"Compare these\n\n/repo/.kax/attachments/sample.png\n/repo/.kax/attachments/sample.png\n/repo/.kax/attachments/notes.pdf",
          attachments:[{path:".kax/attachments/sample.png",mediaType:"image/png"}]});
        for (const id of ["one","two","bad"]) {
          push("tool_call",{id,name:"image_generation",input:{}});
          push("tool_result",{id,output:id==="bad"?"error.png":"out.png",isError:id==="bad"});
        }
        push("assistant_text",{text:"Updated the image."});
        push("turn_complete",{});
      }}><Text>Gallery</Text></Button>
      <Button testID="rewind" onPress={()=>{
        store.connectionState.set("connected");
        push("user_message",{text:"Check the changelog"},"2025-02-12T02:45:00Z");
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true'));
      }}><Text>Rewind</Text></Button>
      <Button testID="cleanup" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"fixture",machineId:"local",
          state:"dead",cwd:"/repo",vendor:"claude",lastSeq:1,cleanupThreat:{daysLeft:0.4}}]}));
      }}><Text>Cleanup</Text></Button>
      <Button testID="copy-failed" onPress={()=>emit(JSON.stringify({type:"session.event",sessionId:"fixture",
        requestId:"copy-1",seq:-1,event:{kind:"error",data:{message:"Vault unavailable"}}}))}><Text>Retry</Text></Button>
      <Button testID="loops" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:[{name:"loop",source:"kax"}]}));
        store.updateSettings({summaryCard:{wide:true,narrow:true}});
      }}><Text>Loops</Text></Button>
      <Button testID="vendor-loop" onPress={()=>{
        store.updateSettings({summaryCard:{wide:true,narrow:true}});
        push("loop",{source:"vendor",status:"active",prompt:"Review results",schedule:{mode:"dynamic",delaySeconds:65},fires:1});
      }}><Text>Vendor</Text></Button>
      <Button testID="screen" onPress={()=>{
        push("tool_call",{toolCallId:"a",name:"mcp__cua__click",input:{}});
        push("tool_call",{toolCallId:"b",name:"mcp__cua__scroll",input:{}});
        push("tool_call",{toolCallId:"c",name:"mcp__cua__type",input:{},subagentId:"worker"});
      }}><Text>Screen</Text></Button>
      <Button testID="screen-result" onPress={()=>push("tool_result",{toolCallId:"b",output:"ok"})}><Text>Result</Text></Button>
      <Button testID="screen-idle" onPress={()=>push("state_update",{state:"idle"})}><Text>Idle</Text></Button>
      <Button testID="quiet" onPress={()=>{
        const ts = new Date(Date.now()-11*60_000).toISOString();
        push("tool_call",{id:"quiet",name:"mcp__kax__asset_studio__generate_image",input:{}},ts);
        push("tool_result",{id:"quiet",output:{structuredContent:{id:"quiet",status:"running",prompt:"Logo"}}},ts);
      }}><Text>Quiet</Text></Button>
      <Button testID="never" onPress={()=>store.settings.set({...store.settings(),stallMinutes:0})}><Text>Never</Text></Button>
      <Button testID="tasks" onPress={()=>{
        push("tool_call",{id:"build",name:"Bash",input:{command:"npm run dev",description:"Start dev server"}});
        push("tool_result",{id:"build",output:"started",backgroundTaskId:"job-1"});
        push("tool_call",{id:"image",name:"mcp__kax__asset_studio__generate_image",input:{}});
        push("tool_result",{id:"image",output:{structuredContent:{id:"art",status:"completed",prompt:"App icon"}}});
      }}><Text>Tasks</Text></Button>
      <Button testID="shell-done" onPress={()=>push("status",{phase:"task_notification",detail:"done",
        task:{taskId:"job-1",toolUseId:"build",status:"completed",summary:"completed (exit code 0)"}})}><Text>End job</Text></Button>
      <Button testID="next-task" onPress={()=>push("user_message",{text:"What else?"})}><Text>Next</Text></Button>
      <Button testID="held" onPress={()=>push("user_message",{
        userId:"author",name:"Taylor",text:"📂 @Old and @Lee",
        mentions:[{userId:"sam",name:"Old",start:2,len:4},
          {userId:"sam",name:"Lee",start:11,len:4,relayUrl:"https://elsewhere.example"}],
      })}><Text>Held</Text></Button>
      <Button testID="viewers" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"presence",sessionId:"fixture",viewers:[
          {userId:"local-nsh",name:"Alex",role:"owner"},
          {userId:"sam",name:"Sam Taylor",role:"collaborator",verified:true},
          {userId:"lee",name:"Lee",role:"observer"},
          {userId:"pat",name:"Pat Gomez",role:"observer"},
        ]}));
        emit(JSON.stringify({type:"mention.state",sessionId:"fixture",pending:{sam:2}}));
      }}><Text>Viewers</Text></Button>
      <Button testID="mcp" onPress={()=>{
        store.connectionState.set("connected");
        push("mcp_status",{servers:[
          {name:"Files",origin:"vendor",status:"connected",tools:4},
          {name:"Tracker",origin:"session",status:"failed",error:"Could not reach the server."},
          {name:"Docs",status:"pending"},
        ]});
      }}><Text>MCP</Text></Button>
      <Button testID="profiles" onPress={()=>{showProfiles=true;}}><Text>Profiles</Text></Button>
      <Button testID="gemini-profile" onPress={()=>{
        showProfiles=true;
        store.connectionState.set("connected");
        emit(roster.replace('"vendor":"codex"','"vendor":"gemini","tracked":true,"profileId":"google"'));
        emit(JSON.stringify({type:"machine.models.result",models:[{id:"flash",label:"Flash",vendor:"gemini"}]}));
      }}><Text>Gemini</Text></Button>
      {childLog().startsWith("profile:")?<Text>{childLog()}</Text>:null}
      <Button testID="efforts" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"base"'));
        emit(JSON.stringify({type:"machine.models.result",models:[
          {id:"base",label:"Base",vendor:"codex",efforts:["low","medium","high"],defaultEffort:"medium"},
          {id:"next",label:"Next",vendor:"codex",efforts:[]},
        ]}));
      }}><Text>Effort</Text></Button>
      <Button testID="no-levels" onPress={()=>emit(roster.replace('"state":"alive"',
        '"state":"alive","tracked":true,"model":"next"'))}><Text>None</Text></Button>
      <Button testID="pending-effort" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"base","pendingModel":"next"'));
        emit(JSON.stringify({type:"machine.models.result",models:[
          {id:"base",label:"Base",vendor:"codex",efforts:["low","medium"],defaultEffort:"medium"},
          {id:"next",label:"Next",vendor:"codex",efforts:["high","ultra"],defaultEffort:"high"},
        ]}));
      }}><Text>Pending</Text></Button>
      <Button testID="models" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"repo",machineId:"local",name:"Repo",path:"/repo"}]}));
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true'));
        emit(JSON.stringify({type:"machine.models.result",models:[{id:"next",label:"Next model",vendor:"codex"}]}));
        emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:[
          {name:"model",source:"kax"},{name:"goal",source:"kax",refusal:"vendorLacksCapability"},
          {name:"init",source:"kax"},{name:"1m",source:"kax"},{name:"new",source:"kax"},
          {name:"explain",source:"vendor",description:"Explain selected code"},
        ]}));
      }}><Text>Models</Text></Button>
      {store.draftMode()?<Text>{"Draft provider: "+store.spawnVendor()}</Text>:null}
      <Button testID="running-long" onPress={()=>{
        store.connectionState.set("connected");
        store.settings.update(s=>({...s,locale:"ja"}));
        push("status",{phase:"session_metadata",model:"base[1m]"});
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"default"'));
        emit(JSON.stringify({type:"machine.models.result",models:[
          {id:"default",label:"Default",vendor:"codex",efforts:["low"]},
          {id:"base",label:"Base",vendor:"codex",efforts:["high"]},
          {id:"base[1m]",label:"base[1m]",vendor:"codex"},
        ]}));
      }}><Text>Live 1M</Text></Button>
      <Button testID="bound-default" onPress={()=>{
        store.connectionState.set("connected");
        store.settings.update(s=>({...s,locale:"zh-CN"}));
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"default"'));
        emit(JSON.stringify({type:"machine.models.result",models:[
          {id:"base",label:"Base",vendor:"codex",origin:"cli"},
          {id:"gateway/claude",label:"Proxied Claude",vendor:"codex",origin:"endpoint"},
          {id:"gateway/gpt-5",label:"Proxied GPT",vendor:"codex",origin:"endpoint"},
        ]}));
      }}><Text>Bound</Text></Button>
      <Button testID="missing-long" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"base[1m]"'));
        emit(JSON.stringify({type:"machine.models.result",models:[{id:"base",label:"Base",vendor:"codex"}]}));
      }}><Text>Old 1M</Text></Button>
      <Button testID="long-model" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"state":"alive"','"state":"alive","tracked":true,"model":"base"'));
        emit(JSON.stringify({type:"machine.models.result",models:["base","base[1m]"].map(id=>({id,label:id,vendor:"codex"}))}));
        emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:[{name:"1m",source:"kax"}]}));
      }}><Text>1M</Text></Button>
      <Button testID="queue" onPress={()=>{
        store.connectionState.set("connected");
        const at = new Date().toISOString();
        emit(JSON.stringify({type:"queue.state",sessionId:"fixture",entries:[
          {id:"one",userId:"local-nsh",name:"Alex",text:"Review the changes\n"+"📚".repeat(130),at},
          {id:"two",userId:"other",name:"Taylor",text:"Check navigation",steering:true,at},
        ]}));
      }}><Text>Queue</Text></Button>
      <Button testID="missing-cli" onPress={()=>emit(JSON.stringify({type:"daemon.info.result",machineId:"local",capabilities:[],
        unavailable:[{vendor:"codex",reason:"The configured command is missing."}]}))}><Text>Missing CLI</Text></Button>
      <Button testID="adapter" onPress={()=>emit(JSON.stringify({type:"daemon.info.result",machineId:"local",capabilities:["codex"],
        adapters:[{vendor:"codex",mode:"pty"}]}))}><Text>Adapter</Text></Button>
      <Button testID="pty" onPress={()=>emit(roster.replace('"state":"alive"','"state":"alive","mode":"pty"'))}><Text>PTY</Text></Button>
      <Button testID="delegations" onPress={()=>{
        for (let i=1;i<=7;i++) {
          push("tool_call",{toolCallId:"team-"+i,name:"Agent",input:{description:"Check part "+i,prompt:"Check the package"}});
          push("subagent",{subagentId:"worker-"+i,toolCallId:"team-"+i,background:false,status:i===1?"completed":"running",
            summary:"Inspecting part "+i,totalTokens:100+i});
        }
      }}><Text>Team</Text></Button>
      <Button testID="delegate" onPress={()=>{
        delegated.set(true);
        push("user_message",{text:"Review the update"});
        push("tool_call",{toolCallId:"review",name:"Agent",input:{description:"Review patch",prompt:"Check the return value"}});
      }}><Text>Delegate</Text></Button>
      <Button testID="delegate-child" onPress={()=>{
        const list=JSON.parse(roster);
        list.sessions.push({...list.sessions[0],sessionId:"reviewer",parentSessionId:"fixture",parentToolCallId:"review"});
        emit(JSON.stringify(list));
      }}><Text>Child</Text></Button>
      {delegated()?<>
      <Button testID="child-active" onPress={()=>{
        store.connectionState.set("connected");
        push("subagent",{toolCallId:"review",subagentId:"reader",status:"running",background:false,
          canStop:true,canBackground:true,canInput:true});
      }}><Text>Active child</Text></Button>
      <Button testID="child-observe" onPress={()=>emit(JSON.stringify({type:"presence",sessionId:"fixture",
        viewers:[{userId:"local-nsh",role:"observer"}]}))}><Text>Observe</Text></Button>
      {childLog()?<Text>{childLog()}</Text>:null}
      </>:null}
      <Button testID="workers" onPress={()=>{
        push("subagent",{subagentId:"reader",background:true,status:"running",name:"Read files"});
        push("subagent",{subagentId:"reader",background:true,status:"completed",name:"Read files",totalTokens:203});
        push("subagent",{subagentId:"tester",background:true,status:"running",name:"Run suite",canStop:true});
        push("subagent",{subagentId:"hidden",background:true,status:"running",name:"Ambient",ambient:true});
      }}><Text>Workers</Text></Button>
      <Button testID="finish-worker" onPress={()=>push("subagent",{subagentId:"tester",background:true,status:"completed"})}><Text>Done</Text></Button>
      {[60,65,70].map(n=><Button testID={"usage-"+n} onPress={()=>push("usage_update",{used:n*1000,size:100000})}><Text>{String(n)}</Text></Button>)}
      <Button testID="compact" onPress={()=>push("status",{phase:"compacted"})}><Text>Compact</Text></Button>
      <Button testID="edit" onPress={()=>{
        push("user_message",{text:"Update the title"});
        push("tool_call",{id:"edit",name:"Edit",input:{file_path:"/repo/header.ts",old_string:"const title = 'Old';",new_string:"const title = 'New';"}});
      }}><Text>Edit file</Text></Button>
      <Button testID="refuse-edit" onPress={()=>push("tool_result",{id:"edit",isError:true,output:"Rejected"})}><Text>Reject edit</Text></Button>
      <Button testID="apply-edit" onPress={()=>push("tool_result",{id:"edit",output:"Updated"})}><Text>Apply edit</Text></Button>
      <Button testID="patch" onPress={()=>{
        push("user_message",{text:"Add two files"});
        push("tool_call",{id:"patch",name:"apply_patch",input:{input:"*** Begin Patch\n*** Add File: src/one.ts\n+first line\n*** Add File: src/two.ts\n+second line\n*** End Patch"}});
        push("tool_result",{id:"patch",output:"Success"});
      }}><Text>Patch files</Text></Button>
      <Button testID="context" onPress={()=>{
        const context = "first context\nb\nc\nd\ne\nf\ng\n";
        push("user_message",{text:"Change last line"});
        push("tool_call",{id:"context",name:"Edit",input:{file_path:"a.ts",old_string:context+"old",new_string:context+"new"}});
        push("tool_result",{id:"context",output:"Success"});
      }}><Text>Context</Text></Button>
      <Button testID="shell-code" onPress={()=>{
        push("user_message",{text:"Check command"});
        push("tool_call",{id:"shell-code",name:"Bash",input:{command:
          "echo 'literal [url](file) <tag>'\nexport COUNT=42\nprintf '%s' '"+ "abcdef".repeat(24)+"'"}});
        push("tool_result",{id:"shell-code",output:"sample",exitCode:0});
      }}><Text>Code</Text></Button>
      <Button testID="ignored-edits" onPress={()=>{
        store.connectionState.set("connected");
        push("user_message",{text:"Build changes"});
        push("tool_call",{id:"build",name:"fileChange",input:{changes:
          [".github/check.yml","dist/app.js","dist2/widget.ts","build.log"].map(path=>({path,kind:{type:"add"},diff:"file contents"}))}});
        push("tool_result",{id:"build",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Build files</Text></Button>
      <Button testID="checkout-edits" onPress={()=>{
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"repo",machineId:"local",name:"Repo",path:"/repo",
          vcs:{kind:"git",capabilities:{isolation:"worktree"}}}]}));
        emit(JSON.stringify({type:"worktree.list.result",projectId:"repo",worktrees:[
          {worktreeId:"main",projectId:"repo",path:"/repo",isPrimary:true,ref:"refs/heads/main",status:{state:"clean",changedFiles:0}},
          {worktreeId:"side",projectId:"repo",path:"/linked",isPrimary:false,ref:"refs/heads/FixTests",status:{state:"clean",changedFiles:0}},
        ]}));
        store.machinePlugins.set({local:[{enabled:true,blocked:[],manifest:{id:"kax.git-panel",name:"Git",version:"1"}}]});
        push("user_message",{text:"Linked checkout"});
        push("tool_call",{id:"trees",name:"fileChange",input:{changes:
          ["/repo/main.ts","/linked/tests.ts"].map(path=>({path,kind:{type:"add"},diff:"file contents"}))}});
        push("tool_result",{id:"trees",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Checkouts</Text></Button>
      <Button testID="nested-edits" onPress={()=>{
        roster=JSON.stringify({type:"session.list.result",sessions:[
          {sessionId:"fixture",machineId:"local",vendor:"codex",cwd:"/repo/src",repoRoot:"/repo",state:"alive",lastSeq:0}]});
        push("user_message",{text:"Repository changes"});
        push("tool_call",{id:"nested",name:"fileChange",input:{changes:
          ["/repo/src/app.ts","/repo/package.json","/tmp/example.ts"].map(path=>({path,kind:{type:"add"},diff:"added line"}))}});
        push("tool_result",{id:"nested",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Nested edits</Text></Button>
      <Button testID="long-files" onPress={()=>{
        push("user_message",{text:"Review three files"});
        push("tool_call",{id:"long-files",name:"fileChange",input:{changes:[
          {path:"first.ts",kind:{type:"add"},diff:Array.from({length:80},(_,i)=>"const n"+i+" = "+i+";").join("\n")},
          {path:"second.ts",kind:{type:"add"},diff:"second file content"},
          {path:"third.ts",kind:{type:"add"},diff:Array.from({length:50},(_,i)=>"last "+i).join("\n")},
        ]}});
        push("tool_result",{id:"long-files",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Long files</Text></Button>
      <Button testID="rewrite-move" onPress={()=>{
        const path="/repo/previously/under/a/very/long/directory/name/original.ts";
        push("user_message",{text:"Move rewritten file"});
        push("tool_call",{id:"rewrite",name:"Write",input:{file_path:path,content:"const value = 42;"}});
        push("tool_result",{id:"rewrite",output:"File updated."});
        push("tool_call",{id:"move",name:"fileChange",input:{changes:[
          {path,kind:{type:"update",move_path:"/repo/src/final.ts"},diff:"@@ -1 +1 @@\n-const value = 42;\n+const value = 43;"},
        ]}});
        push("tool_result",{id:"move",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Move</Text></Button>
      <Button testID="large-diff" onPress={()=>{
        push("user_message",{text:"Generated source"});
        push("tool_call",{id:"large",name:"fileChange",input:{changes:[
          {path:"generated.TS",kind:{type:"add"},diff:Array.from({length:401},(_,i)=>'const source'+i+' = "<tag>&";').join("\n")},
          {path:"raw.data",kind:{type:"add"},diff:"  <raw>&"},
        ]}});
        push("tool_result",{id:"large",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Generated</Text></Button>
      <Button testID="wide" onPress={()=>{
        push("user_message",{text:"Long lines"});
        push("tool_call",{id:"wide",name:"fileChange",input:{changes:[
          {path:"comment.ts",kind:{type:"add"},diff:"/* start\nconst inside = 1;\nend */ const outside = 2;"},
          {path:"wide.ts",kind:{type:"add"},diff:"const values = ["+"100, ".repeat(60)+"200];\nexport {values};"},
        ]}});
        push("tool_result",{id:"wide",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Wide</Text></Button>
      <Button testID="many" onPress={()=>{
        push("user_message",{text:"Many files"});
        push("tool_call",{id:"many",name:"fileChange",input:{changes:
          ["d.ts","a.ts","b.ts","c.ts","/tmp/scratch.ts"].map(path=>({
            path,kind:{type:"add"},diff:path.startsWith("/")?"scratch code":"workspace code",
          }))}});
        push("tool_result",{id:"many",output:"completed"});
        push("state_update",{state:"idle"});
      }}><Text>Many</Text></Button>
      <Button testID="failed-command" onPress={()=>push("tool_result",{
        id:"1",output:"message\r\n".repeat(14)+"last\r\n",isError:true,exitCode:2,
      })}><Text>Fail</Text></Button>
      <Button testID="combined" onPress={()=>{
        push("user_message", { text:"Compare" });
        push("tool_call", { id:"both", name:"exec", input:
          "text(await tools.exec_command({cmd:'git branch'})); text(await tools.exec_command({cmd:'git tag'}))" });
        push("tool_result", {id:"both",output:"Batch interrupted",isError:true});
        push("state_update",{state:"idle"});
      }}><Text>Combined</Text></Button>
      </View>
      <Button testID="plan" onPress={()=>{
        push("state_update",{state:"running"});
        push("plan",{entries:[{content:"Read files",status:"completed"},{content:"Run checks",status:"in_progress"}]});
        push("tool_result",{id:"1",output:"clean"});
      }}><Text>Plan</Text></Button>
      <Button testID="settle" onPress={()=>push("state_update",{state:"idle"})}><Text>Settle</Text></Button>
      <View class="flex-row gap-1">
      <Button testID="helper-batch" onPress={() => {
        push("user_message",{text:"Inspect branches"});
        push("tool_call",{toolCallId:"wrapper",name:"functions.exec",input:{
          input:"await eval(load('batch'))({cmd:'git branch',yield_time_ms:10}, 'git tag')",
        }});
        for(const [command,output] of [["git tag","v2.1"],["git branch","* topic"]]) {
          const toolCallId="exec-"+seq;
          push("tool_call",{name:"commandExecution",toolCallId,input:{command}});
          push("tool_result",{toolCallId,output,exitCode:0,isError:false});
        }
        push("tool_result",{toolCallId:"wrapper",isError:false,
          output:"Script completed\nWall time: 0.1 seconds\nOutput:\n* topic\nv2.1"});
        push("state_update",{state:"idle"});
      }}><Text>Helpers</Text></Button>
      <Button testID="block-batch" onPress={() => {
        push("user_message", {text:"Compare"});
        push("tool_call", {toolCallId:"blocks",name:"exec",input:
          "text(await tools.exec_command({cmd:'git branch'})); text(await tools.exec_command({cmd:'git tag'}))"});
        push("tool_result", {toolCallId:"blocks",output:[1,0].map(i=>({
          type:"text",text:"Script completed\r\nWall time: 0.2 seconds\r\nOutput:\r\n"+JSON.stringify({
            i,status:"fulfilled",value:{output:i?"v2.1":"* topic",exit_code:0,chunk_id:String(i),wall_time_seconds:0.2},
          }),
        }))});
        push("state_update",{state:"idle"});
      }}><Text>Blocks</Text></Button>
      <Button testID="batch" onPress={() => {
        push("user_message", { text: "Check branches" });
        push("tool_call", { toolCallId: "cell", name: "exec", input:
          "text(await tools.exec_command({cmd:'git branch'})); text(await tools.exec_command({cmd:'git tag'}))" });
        push("tool_result", { toolCallId: "cell", output: JSON.stringify([
          { i: 1, status: "fulfilled", value: { output: "v1.2", exit_code: 0, chunk_id: "b", wall_time_seconds: 0.2 } },
          { i: 0, status: "fulfilled", value: { output: "* feature", exit_code: 0, chunk_id: "a", wall_time_seconds: 0.1 } },
        ]) });
        push("state_update",{state:"idle"});
      }}><Text>Batch</Text></Button>
      </View>
      <Button testID="mentions" onPress={()=>{
        store.connectionState.set("connected");
        push("assistant_text",{text:"See clips/absent.mp4 and clips/a.mp4 twice: clips/a.mp4. Also `clips/b.mov` and [demo](clips/c.webm). Next clips/d.mp4\n\n~~~sh\nclips/skip.mp4\n~~~\n\nhttps://example.invalid/clip.mp4"});
      }}><Text>Clips</Text></Button>
      <Button testID="media" onPress={()=>{
        store.connectionState.set("connected");
        push("assistant_text",{text:"![Recording](out/my%20clip.mp4)\n\n![Poster](out.png)\n\n![Remote](https://example.invalid/clip.mp4) ![Second](out.png)\n\nCaption.\n\n![After](.kax/attachments/sample.png)"});
      }}><Text>Media</Text></Button>
      <Button testID="replay-reply" onPress={()=>{
        const snapshot=JSON.parse(roster);
        snapshot.sessions[0].lastSeq=seq+2;
        roster=JSON.stringify(snapshot);
        emit(roster);
        setTimeout(()=>{
          push("user_message",{text:"Show results"});
          push("assistant_text",{text:"Saved results."});
        },100);
      }}><Text>Replay</Text></Button>
      <Button testID="live-reply" onPress={()=>{
        push("user_message",{text:"Any updates?"});
        push("assistant_text",{text:"Build completed.\n\nAll tests passed.\n\nReady to review."});
      }}><Text>Reply</Text></Button>
      <Button testID="append-reply" onPress={()=>push("assistant_text",{delta:" More details."})}><Text>Append</Text></Button>
      <Button testID="fragment" onPress={() => push("assistant_text", { text: "Partial answer.\n\n".repeat(28) })}><Text>Fragment</Text></Button>
      <Button testID="essay" onPress={() => {
        push("user_message", { text: "Explain" });
        push("assistant_text", { text: "A long paragraph.\n\n".repeat(80) });
      }}><Text>Essay</Text></Button>
      <Button testID="stop" onPress={() => push("status", {phase:"turn/completed"})}><Text>Stop</Text></Button>
      <Button testID="error" onPress={() => push("error", { message: "Late error" })}><Text>Error</Text></Button>
      <Button testID="long" onPress={() => push("tool_result", { id: "1", output: "line\n".repeat(14) + "last" })}><Text>Long</Text></Button>
      <Button testID="history" onPress={() => batch(()=>{
        for(let i=0;i<20;i++){
          push("user_message",{text:"Question "+i});
          push("assistant_text",{text:"Answer "+i});
          push("turn_complete",{});
        }
      })}><Text>History</Text></Button>
      <Button testID="round" onPress={() => {
        push("user_message", { text: "Explain the change" });
        push("tool_call", { id: "3", name: "Bash", input: { command: "git log" } });
        push("tool_result", { id: "3", output: "one commit" });
        push("assistant_text", { text: "One change" });
      }}><Text>Round</Text></Button>
      <Button testID="append" onPress={() => push("tool_call", { id: "2", name: "Bash", input: { command: "git diff" } })}><Text>Append</Text></Button>
      <Button testID="finish" onPress={() => {
        if (!store.activeTranscript().toolResults["1"]) push("tool_result", { id: "1", output: "clean", exitCode: 0 });
        push("tool_result", { id: "2", output: "unchanged", exitCode: 0 });
      }}><Text>Finish</Text></Button>
      {store.activeWorkspacePage()==="home"?<Text>{"Home · "+store.activeSession()?.sessionId+" · "+store.activeSession()?.state}</Text>:store.hasReferenceColumn()?<ReferenceColumn store={store}/> : <SessionColumn store={store} />}
    </View>
  );
});
