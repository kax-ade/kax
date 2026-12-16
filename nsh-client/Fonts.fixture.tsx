import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { displayFamily, monoFamily } from "./src/fonts";
import { applyKaxTheme } from "./src/theme";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  const store=createKaxStore({onEvent(){}} as unknown as KaxClient);
  applyKaxTheme(store.settings().themePreset,store.settings().fonts);
  return <View class="flex-1 bg-background p-4 gap-3">
    <Text class="text-2xl text-foreground" style={{fontFamily:displayFamily()}}>What are we working on?</Text>
    <Text class="text-2xl text-foreground">What are we working on?</Text>
    <Text class="text-2xl text-foreground" style={{fontFamily:monoFamily()}}>What are we working on?</Text>
    <Button testID="edit" onPress={()=>store.openSettings("appearance")}><Text class="text-foreground">Edit</Text></Button>
    <SettingsModal store={store}/>
  </View>;
});
