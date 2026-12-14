import { mount, signal, Text, View } from "nsh";
import { JoinServer } from "./src/components/JoinServer";
import type { KaxStore } from "./src/store";

mount(()=>{
  let attempts=0;
  const fetchImpl:typeof fetch = async input=>{
    const url=String(input);
    if (url.includes("slow.invalid")) await new Promise(resolve=>setTimeout(resolve,400));
    if (url.includes("lab.invalid") && ++attempts===3) return new Response("{}",{status:404});
    return new Response(JSON.stringify({product:"kax",apiVersion:"1.0.0"}),{status:200});
  };
  const done=signal("");
  const store={officialRelay:()=>"",serverLogin:{
    begin:async(url:string)=>JSON.stringify({userCode:"ABCD",verificationUrl:url+"/device?user_code=ABCD",interval:1}),
    poll:async()=>"demo",
    cancel:()=>{},
    finish:async(id:string)=>{done.set("connected:"+id);},
  }} as unknown as KaxStore;
  return <View class="flex-1 bg-background"><Text>{done()}</Text>
    <JoinServer store={store} close={()=>{}} fetchImpl={fetchImpl} launch={async()=>{}}/></View>;
});
