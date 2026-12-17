import { mount,signal,Text,View,WebView,type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { pluginLanguage,studioPage } from "./src/components/StudioPane";

// The guest echoes its language history. Reloading the document loses the first entry.
const source=`<script>
addEventListener("message",event=>{
  const identity=event.data, port=event.ports[0];
  if(identity?.type!=="kax-plugin-bridge.init" || !port)return;
  const history=[];
  function report(locale){
    history.push(locale);
    port.postMessage({...identity,type:"kax-plugin-bridge.call",method:"host.sendAgent",params:{text:history.join("/")}});
  }
  port.onmessage=e=>{if(e.data.type==="kax-plugin-bridge.locale.changed")report(e.data.locale);};
  report(identity.locale);
});
</script>`;

mount(()=>{
  const store=createKaxStore();
  store.settings.update(s=>({...s,locale:"zh-CN"}));
  let view:WebViewRef|undefined;
  const log=signal("waiting");
  const active=signal(true);
  const language=pluginLanguage(store,"test",active,data=>view?.postMessage(data));
  const html=studioPage(source,{kind:"studio",title:"Demo",id:"demo",machineId:"m",origin:"local",root:"/repo",projectKey:"p",version:"1"},"test",language.initial());
  return <View class="flex-1 bg-background">
    <Button testID="switch-language" onPress={()=>store.settings.update(s=>({...s,locale:"ja"}))}><Text class="text-foreground">日本語</Text></Button>
    <Text class="text-foreground">{log()}</Text>
    <WebView class="flex-1" incognito allowNavigation={[]} html={html} ref={node=>{view=node;}}
      onMessage={e=>{const m=JSON.parse(e.data);if(!language.receive(m))log.set(m.payload??"unexpected");}}/>
  </View>;
});
