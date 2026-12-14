import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { createKaxStore } from "./src/store";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  const store=createKaxStore();
  store.openSettings("about");
  let reads=0;
  let attempts=0;
  const fixture={...store,
    officialRelay:()=>"https://example.test/path",
    thirdPartyNotices:async()=>{
      if (!attempts++) throw Error();
      return "Licence text";
    },
    changelog:async()=>"## [1.0.0] — 2026-01-01\nRelease",
    redactionHome:()=>"/home/person",
    feedbackScreenshot:async()=>null,
    saveFeedback:async(report:string)=>{
      const data=JSON.parse(report);
      if (data.format!=="kax-feedback/v1" || data.screenshot!==null || data.text.includes("secret") ||
          !data.text.includes("ready ~/repo") || !data.text.includes("Example")) throw Error("unexpected report");
      return true;
    },
    diagnosticsSnapshot:async()=>{
    if (++reads>1) throw Error("test failure");
    return new Promise<string>(resolve=>setTimeout(()=>resolve(JSON.stringify({
      home:"/home/person",lines:["ready /home/person/repo token=secret"],
    })),60));
  }};
  return <Window id="diagnostics" defaultSize={{width:1060,height:820}}>
    <View class="flex-1 bg-background">
      <SettingsModal store={fixture} openExternal={async()=>false}/>
    </View>
  </Window>;
});
