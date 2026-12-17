import {Scroll,Text,View} from "nsh";
import {Button,Dialog} from "nsh/base";
import {sidebarCatalog} from "../locale";
import type {LibraryPrompt} from "../assetLibrary";
import type {KaxStore} from "../store";

export function AssetReview(props:{store:KaxStore;prompt:LibraryPrompt}){
  const q=props.prompt;
  const t=()=>sidebarCatalog(props.store.settings().locale).workspace.pluginConfirm;
  const title=()=>(q.purchase?t().titlePurchase:t().titleAllowance).replace("{{plugin}}","Gear Zero Assets");
  return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50"
    class="m-auto w-[480px] max-w-[95%] max-h-[95%] bg-background border border-border shadow-lg rounded-xl p-5 gap-3"
    onOpenChange={e=>{if(!e.open)q.finish(false);}}>
    <Text class="text-base font-semibold text-foreground">{title()}</Text>
    <Text class="text-sm text-muted-foreground">{q.purchase?t().effectPurchase:t().effectAllowance}</Text>
    <Scroll class="max-h-80 shrink rounded-md bg-muted p-2">
      <Text class="text-sm text-foreground">{q.text}</Text>
    </Scroll>
    <Text class="text-xs text-muted-foreground">{q.purchase?t().limitPurchase:t().limitAllowance}</Text>
    <View class="flex-row justify-end gap-2">
      <Button testID="deny-library" class="rounded-md px-3 py-2 hover:bg-accent" onPress={()=>q.finish(false)}>
        <Text class="text-sm text-foreground">{t().deny}</Text>
      </Button>
      <Button testID="allow-library" class="rounded-md px-3 py-2 bg-primary" onPress={()=>q.finish(true)}>
        <Text class="text-sm text-primary-foreground">{q.purchase?t().allow:t().setAllowance}</Text>
      </Button>
    </View>
  </Dialog>;
}
