import { mount, signal, Text, View } from "nsh";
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
  const store={officialRelay:()=>"",serverLogin:{
    begin:async(url:string)=>{
      server=url;
      const userCode=url.includes("server.invalid")?"ABCD":"ABCD1234";
      return JSON.stringify({userCode,verificationUrl:url+"/device?user_code="+userCode,
        interval:1,keyFingerprint:"123-456",expiresAt:Date.now()+60000});
    },
    poll:async()=>server.includes("deny.invalid")?["denied","expired","approved:demo"][polls++]:
      server.includes("limit.invalid")?"rate-limited":"approved:demo",
    password:async(url:string,email:string,password:string)=>{
      if (url!=="https://old.invalid" || email!=="member@example.org" || password!=="pass") throw Error("Wrong destination");
      return "member";
    },
    cancel:()=>{},
    finish:async(id:string)=>{done.set("connected:"+id);},
  }} as unknown as KaxStore;
  return <View class="flex-1 bg-background"><Text>{done()}</Text>
    <JoinServer store={store} close={()=>{}} fetchImpl={fetchImpl} launch={async()=>{}}/></View>;
});
