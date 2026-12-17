import { keymap, mount, signal, Text, View } from "nsh";
import { JoinServer } from "./src/components/JoinServer";
import type { KaxStore } from "./src/store";

mount(()=>{
  let attempts=0;
  const fetchImpl:typeof fetch = async (input,init)=>{
    const url=String(input);
    if (url.endsWith("/auth/config")) {
      if (init?.redirect!=="error") throw Error("Unexpected redirect mode");
      if (url.includes("old.invalid")) return new Response("{}",{status:404});
      if (url.includes("retry.invalid") && attempts++===0) return new Response("{}",{status:503});
      return new Response(JSON.stringify({emailVerificationRequired:true,localLoginEnabled:false,clerkEnabled:!url.includes("phone.invalid")}));
    }
    if (url.includes("slow.invalid")) await new Promise(resolve=>setTimeout(resolve,400));
    if (url.includes("lab.invalid") && ++attempts===3) return new Response("{}",{status:404});
    return new Response(JSON.stringify({product:"kax",apiVersion:"1.0.0"}),{status:200});
  };
  const done=signal("");
  let server="";
  let polls=0;
  const approved="approved:"+JSON.stringify({accountId:"demo",recoveryCode:null});
  const member=JSON.stringify({accountId:"member",recoveryCode:null});
  const settings=signal({locale:"en"});
  keymap.bind("f7",()=>settings.set({locale:"zh-CN"}),{when:"always",forFocus:true});
  keymap.bind("f8",()=>settings.set({locale:"ja"}),{when:"always",forFocus:true});
  const store={settings,officialRelay:()=>"",serverLogin:{
    refresh:()=>{},
    saveKit:async(text:string,name:string)=>text.includes("Recovery code:  ABCD-EFGH-JKLM-NPQR")
      && text.includes("Account:        Alex") && name.startsWith("kax-recovery-code-fresh.invalid-"),
    recover:async(id:string,method:string,value:string)=>{
      if (id!=="existing") throw Error("Incorrect account");
      if (method==="approval") {
        if (server.includes("approve.invalid") && polls++===0) throw Error("Network interrupted");
        return server.includes("approve.invalid");
      }
      return method==="code" && value==="ABCD-EFGH-JKLM-NPQR";
    },
    acknowledge:(id:string,code:string)=>{
      if (id!=="new" || code!=="ABCD-EFGH-JKLM-NPQR") throw Error("Wrong acknowledgment");
    },
    cancelProof:()=>{},
    proof:async(url:string)=>{
      if (!url.includes("proof.old.invalid")) return "null";
      if (++attempts===1) throw Error("Unavailable");
      if (attempts===3) await new Promise(resolve=>setTimeout(resolve,400));
      return JSON.stringify({payload:"proof"+attempts,expiresAt:Date.now()+60000});
    },
    register:async(url:string,email:string,password:string,name:string,proof:string)=>{
      if (email!=="member@example.org" || password!=="short123" || name!=="Member") throw Error("Unexpected registration");
      if (url.includes("late.old.invalid")) await new Promise(resolve=>setTimeout(resolve,450));
      if (url.includes("proof.old.invalid")) {
        if (proof==="proof2") return "stale";
        if (proof!=="proof3") throw Error("Wrong proof");
      }
      return url.includes("verify.old.invalid")?"verify":"created";
    },
    begin:async(url:string)=>{
      server=url;
      const userCode=url.includes("server.invalid")?"ABCD":"ABCD1234";
      return JSON.stringify({userCode,verificationUrl:url+"/device?user_code="+userCode,
        interval:1,keyFingerprint:"123-456",expiresAt:Date.now()+60000});
    },
    poll:async()=>server.includes("deny.invalid")?["denied","expired",approved][polls++]:
      /recover.invalid|approve.invalid/.test(server)?'approved:{"accountId":"existing","verification":"567-890"}':
      server.includes("fresh.invalid")?'approved:{"accountId":"new","relayUrl":"https://fresh.invalid","displayName":"Alex","recoveryCode":"ABCD-EFGH-JKLM-NPQR"}':
      server.includes("limit.invalid")?"rate-limited":approved,
    password:async(url:string,email:string,password:string)=>{
      if (url.includes("created.old.invalid")) throw Error("Offline");
      if (url.endsWith(".old.invalid") && password==="short123") return member;
      if (url!=="https://old.invalid" || email!=="member@example.org" || password!=="pass") throw Error("Wrong destination");
      return member;
    },
    cancel:()=>{},
    finish:async(id:string)=>{
      if (server.includes("retry.recover.invalid") && attempts++===0) throw Error("Offline");
      done.set("connected:"+id);
    },
  }} as unknown as KaxStore;
  return <View class="flex-1 bg-background"><Text>{done()}</Text>
    <JoinServer store={store} close={()=>{}} fetchImpl={fetchImpl} launch={async()=>{}}/></View>;
});
