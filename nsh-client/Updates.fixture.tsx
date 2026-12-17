import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createUpdates } from "./src/updates";
import { AppUpdateNotice } from "./src/components/AppUpdateNotice";

mount(()=>{
  const auto=signal(false);
  const downloads=signal(0);
  let version="2",fails=false;
  const updates=createUpdates(auto,()=>auto.set(true),{
    check:async()=>{
      if(fails) throw Error("Offline");
      return {version,url:"https://example.org/installer",canInstall:true,shell:false};
    },
    download:async(progress,options)=>{
      downloads.set(downloads()+1);
      progress?.({received:1024,total:4096});
      await new Promise<void>((_,reject)=>options?.signal?.addEventListener("abort",()=>reject(Error("Cancelled"))));
    },
    install:async()=>{throw Error("Unexpected install");},
    open:async()=>false,
  });
  return <View class="flex-1 bg-background p-4">
    <View class="flex-row gap-4">
      <Button testID="auto" onPress={()=>auto.set(true)}><Text>Opt in</Text></Button>
      <Button testID="launch" onPress={()=>void updates.check("launch")}><Text>Launch</Text></Button>
      <Button testID="hour" onPress={()=>void updates.check("timer")}><Text>Hourly</Text></Button>
      <Button testID="next" onPress={()=>{version="3";fails=false;void updates.check("timer");}}><Text>Next</Text></Button>
      <Button testID="fail" onPress={()=>{fails=true;void updates.check("timer");}}><Text>Fail</Text></Button>
      <Text>{downloads()+" downloads"}</Text>
    </View>
    <AppUpdateNotice updates={updates}/>
  </View>;
});
