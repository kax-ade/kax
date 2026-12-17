import { keymap, mount, signal, Text, View } from "nsh";
import { createKaxStore } from "./src/store";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  const store=createKaxStore();
  const attempts=signal(0);
  const fixture:typeof store={...store,
    updateSettings(patch){store.settings.update(p=>({...p,...patch}));return store.settings();},
    async requestNotificationPermission(){attempts.update(n=>n+1);return "granted";},
  };
  keymap.bind("f7",()=>store.settings.update(p=>({...p,locale:"zh-CN"})),{when:"always",forFocus:true});
  store.openSettings("notifications");
  return <View class="flex-1 bg-background">
    <Text class="text-foreground">{store.settings().notificationMode+":"+store.settings().notifyBackgroundTasks+":"+attempts()}</Text>
    <SettingsModal store={fixture}/>
  </View>;
});
