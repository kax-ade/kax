import { keymap, mount, signal, Text, View } from "nsh";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SettingsModal } from "./src/components/SettingsModal";
import { WorkspaceRail } from "./src/components/WorkspaceRail";

mount(()=>{
  let attempts=0, reads=0;
  let keys=0, downloads=0;
  let uploads=0;
  let resets=0;
  let unsaved=false, retries=0;
  const deletes=signal(0);
  const hello=signal("");
  const store=createKaxStore({onEvent:()=>{},renameLocal:(name:string)=>hello.set(name)} as unknown as KaxClient,{
    onEvent:()=>{},
    resetRecoveryIdentity:async(id:string,url:string,user:string,reviewed:string)=>{
      if(id!=="one" || url!=="https://example.invalid" || user!=="me" || reviewed!=="reviewed-root") throw Error("Wrong account");
      if (!resets++) throw Error("Reset refused");
      unsaved=true;
      return JSON.stringify({code:"ABCD-EFGH-JKLM-NPQR",report:{revokedDevices:2,deregisteredMachines:3,tombstonedArchives:4}});
    },
    deleteAccount:async(id:string,url:string,user:string,password:string)=>{
      if(id!=="one" || url!=="https://example.invalid" || user!=="me") throw Error("Wrong account");
      deletes.update(n=>n+1);
      return JSON.stringify(password==="confirmed"?{kind:"deleted"}:password==="blocked"?
        {kind:"workspace-in-use",workspaces:[{id:"team",name:"Studio",reason:"sole owner"}]}:{kind:"password-incorrect"});
    },
    rotateCode:async(id:string,url:string,user:string,key:string,resume:boolean)=>{
      if(id!=="one" || user!=="me" || url!=="https://example.invalid" || key!=="reviewed-root" || resume!==unsaved)
        throw Error("Wrong account");
      if (resume && !retries++) throw Error("Could not verify code");
      unsaved=true;
      return "ABCD-EFGH-JKLM-NPQR";
    },
    saveKit:async(text:string,name:string)=>text.includes("Recovery code:  ABCD-EFGH-JKLM-NPQR") &&
      text.includes("Account:        Alex") && name.startsWith("kax-recovery-code-example.invalid-"),
    acknowledgeCode:(id:string,code:string)=>{
      if(id!=="one" || code!=="ABCD-EFGH-JKLM-NPQR") throw Error("Wrong code");
      unsaved=false;
    },
    accountPicture:async(id:string,url:string,user:string,action:string)=>{
      if (id!=="one" || url!=="https://example.invalid" || user!=="me") throw Error("Wrong account");
      if (action!=="select") return "";
      store.relayAccounts.update(rows=>rows.map(a=>({...a})));
      if (!uploads++) throw Error("Upload refused");
      return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    },
    exportAccount:async(id:string,url:string,user:string,key:string|null)=>{
      if (url!=="https://example.invalid" || user!=="me" || id!=="one" || (key!==null && key!=="reviewed-root"))
        throw Error("Wrong account");
      return (key?keys++:downloads++) ? "saved":"cancelled";
    },
    signInRequest:async(id:string,url:string,user:string,raw:string)=>{
      const {code,decision,review}=JSON.parse(raw);
      if (url!=="https://example.invalid" || user!=="me" || id!=="one" || code!=="ABCD1234")
        throw Error("Wrong request");
      if (decision && review!=="bound") throw Error("Wrong review");
      if (!decision) store.relayAccounts.update(rows=>rows.map(row=>({...row})));
      return JSON.stringify({status:200,review:"bound",digits:"456-789",
        details:{deviceKind:"desktop",requestedFrom:"192.0.2.1",userAgent:"Desktop"}});
    },
    accountRecovery:async(id:string,url:string,user:string,review:string|null)=>{
      if (url!=="https://example.invalid" || user!=="me" || id!=="one") throw Error("Wrong account");
      if (review) {
        if (review!=="bound") throw Error("Wrong device");
        if (!attempts++) throw Error("Could not approve");
        return "";
      }
      if (!reads++) throw Error("offline");
      return JSON.stringify({state:"configured",secure:true,publicKey:"reviewed-root",canRotate:true,unsaved,
        devices:[{id:"new",name:"Laptop",digits:"123-456",review:"bound"}]});
    },
  } as unknown as RelayFleetClient);
  store.relayAccounts.set([{accountId:"one",relayUrl:"https://example.invalid",userId:"me",
    displayName:"Alex",signedOut:false,hasSecretKey:true}]);
  store.openSettings("account");
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),localDisplayName:"Alex",remoteFeaturesExperiment:true});
  keymap.bind("f7",()=>store.updateSettings({locale:"zh-CN"}),{when:"always",forFocus:true});
  store.updateSettings=patch=>{
    store.settings.set({...store.settings(),...patch});
    return store.settings();
  };
  return <View class="flex-1 flex-row"><WorkspaceRail store={store}/>
    <Text>{"Attempts: "+deletes()}</Text>
    <Text>{"Hello: "+hello()}</Text><SettingsModal store={store}/></View>;
});
