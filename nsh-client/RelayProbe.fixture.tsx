import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { JoinServer } from "./src/components/JoinServer";
import type { KaxStore } from "./src/store";

mount(()=>{
  const mode=signal("");
  const official="https://office.invalid:8443";
  const store={settings:()=>({locale:"en"}),officialRelay:()=>mode()==="stored"?"":official,
    serverLogin:{cancel(){}}} as unknown as KaxStore;
  let attempts=0;
  const fetchImpl:typeof fetch=async input=>{
    if (String(input).endsWith("/auth/config")) return new Response("{}",{status:404});
    const first=++attempts===1;
    await new Promise(resolve=>setTimeout(resolve,first && mode()==="official"?1200:250));
    if (first && mode()!=="insecure") throw Error("Offline");
    return new Response(JSON.stringify({product:"kax",apiVersion:"1.0.0"}));
  };
  const initial=()=>mode()==="stored"?"https://stored.invalid:8443":mode()==="insecure"?"http://office.invalid:8443":undefined;
  return <View class="flex-1 bg-background">
    {mode()?<JoinServer store={store} initialRelayUrl={initial()} fetchImpl={fetchImpl} close={()=>mode.set("")}/>:
      ["official","stored","insecure"].map(key=><Button testID={key} onPress={()=>mode.set(key)}><Text>{key}</Text></Button>)}
  </View>;
});
