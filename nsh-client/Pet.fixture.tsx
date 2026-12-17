import { mount,Text,View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { DesktopPet,togglePet } from "./src/components/DesktopPet";

mount(()=>{
  const id="kax.desktop-pet";
  const store=createKaxStore({onEvent(){},desktopPetSheet:async()=>"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nobsAAAAASUVORK5CYII="} as unknown as KaxClient);
  store.connectionState.set("connected");
  store.machinePlugins.set({local:[{enabled:true,manifest:{id,name:"Desktop Pet",version:"1",contributions:[
    {kind:"widget",id:id+".widget",title:"Desktop Pet",scope:{min:"app",max:"app"}},
  ]}}]});
  return <View class="flex-1 bg-background">
    <Button testID="install" onPress={()=>store.updateSettings({installedPlugins:[id]})}><Text>Install</Text></Button>
    <Button testID="offline" onPress={()=>store.connectionState.set("disconnected")}><Text>Offline</Text></Button>
    <Button testID="uninstall" onPress={()=>store.updateSettings({installedPlugins:[]})}><Text>Remove</Text></Button>
    <Button testID="pet-show" onPress={()=>togglePet(store)}><Text>Show</Text></Button>
    <DesktopPet store={store}/>
  </View>;
});
