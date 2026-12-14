import { mount, View } from "nsh";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  let attempts=0, reads=0;
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:()=>{},
    accountRecovery:async(id:string,url:string,user:string,review:string|null)=>{
      if (url!=="https://example.invalid" || user!=="me" || id!=="one") throw Error("Wrong account");
      if (review) {
        if (review!=="bound") throw Error("Wrong device");
        if (!attempts++) throw Error("Could not approve");
        return "";
      }
      if (!reads++) throw Error("offline");
      return JSON.stringify({state:"configured",secure:true,
        devices:[{id:"new",name:"Laptop",digits:"123-456",review:"bound"}]});
    },
  } as unknown as RelayFleetClient);
  store.relayAccounts.set([{accountId:"one",relayUrl:"https://example.invalid",userId:"me",
    displayName:"Alex",signedOut:false,hasSecretKey:true}]);
  store.openSettings("account");
  return <View class="flex-1"><SettingsModal store={store}/></View>;
});
