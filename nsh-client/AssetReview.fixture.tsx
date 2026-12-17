import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {createKaxStore} from "./src/store";
import {assetLibrary,assetsId,type AssetTab} from "./src/assetLibrary";
import {AssetReview} from "./src/components/AssetReview";

mount(()=>{
  const store=createKaxStore();
  store.settings.set({...store.settings(),pluginConfirmationsOff:true});
  const tab:AssetTab={kind:"assets",id:"a",root:"C:/art",machineId:"desk",projectKey:"pond",version:"1",origin:"local",title:"Library"};
  const buildId="10000000-0000-4000-8000-000000000001";
  const done=signal("");
  const host=assetLibrary(()=>true,()=>{throw Error();},(_tab,instance,method)=>{
    const quote={assetId:"genasset_tree",cost:7,coins:50,server:"https://gearzero.ai",accountId:"user",token:"a".repeat(32),
      limit:30,spent:3,held:2,remaining:25,sessionId:"build:"+buildId,
      build:{id:buildId,machineId:"desk",owner:"user",project:tab.root,title:"Fir"}};
    const value=method.endsWith(".quote")?quote:method;
    setTimeout(()=>host.receive("local",{type:"plugin.result",pluginId:assetsId,contributionId:assetsId+".editor",
      context:{machineId:"desk",workspacePath:tab.root},instanceId:instance,requestId:method,result:{ok:true,value}}),0);
    return method;
  });
  async function request(purchase:boolean){
    const result=await host.review(tab,"editor",purchase?"assets.purchase":"generation.grant",
      {viewGeneration:3,buildId,assetId:"genasset_tree",limit:30}) as {ok:boolean;value:string};
    done.set(result.ok?result.value:"Declined");
  }
  return <View class="flex-1 bg-background">
    <Button testID="buy" onPress={()=>void request(true)}><Text>Purchase</Text></Button>
    <Button testID="grant" onPress={()=>void request(false)}><Text>Grant</Text></Button>
    <Text>{done()}</Text>
    {host.prompt()?<AssetReview store={store} prompt={host.prompt()!}/>:null}
  </View>;
});
