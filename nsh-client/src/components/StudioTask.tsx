import { effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Menu, MenuItem } from "nsh/base";
import { sidebarCatalog } from "../locale";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../ui/tokens";
import type { KaxStore } from "../store";
import type { ReferenceTab } from "../workspace";

type StudioTab=Extract<ReferenceTab,{kind:"studio"}>;

// The package supplies plain text only. Both the picker and the final approval
// belong to the host, including the destination, effect and attribution.
export function StudioTask(props:{store:KaxStore;tab:StudioTab;text:string;finish:(id?:string)=>void}) {
  const workspace=()=>sidebarCatalog(props.store.settings().locale).workspace;
  const picker=()=>workspace().pluginSidebar;
  const confirm=()=>workspace().pluginConfirm;
  const selected=signal("");
  const reviewing=signal(false);
  const chats=()=>props.store.studioChats(props.tab);
  const current=()=>chats().find(chat=>chat.sessionId===selected());
  const name=()=>props.store.studioName(props.tab);
  const machine=()=>props.store.machineDisplayName(props.tab.machineId,props.tab.origin);
  const title=()=>reviewing()?confirm().title.replace("{{plugin}}",name):picker().chooseChat;
  const label=(chat:ReturnType<typeof chats>[number])=>{
    const value=chat.name || chat.sessionId;
    return chat.state==="dead"?picker().resumeChat.replace("{{chat}}",()=>value):value;
  };
  effect(()=>{
    if (selected() && !current()) {
      if (reviewing()) props.finish();
      else selected.set("");
    }
  });
  return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50"
    class="m-auto w-[480px] max-w-[95%] max-h-[95%] bg-background border border-border shadow-lg rounded-xl p-5 gap-3"
    onOpenChange={e=>{if(!e.open) props.finish();}}>
    <Text class="text-base font-semibold text-foreground">{title()}</Text>
    {reviewing()?<View class="gap-1">
      <Text class="text-sm text-muted-foreground">{confirm().effectSendInput.replace(/{{(chat|machine)}}/g,(_,key)=>
        key==="machine"?machine():current()?label(current()!):selected())}</Text>
      <Text class="text-xs text-muted-foreground">{"kax.ui-studio · "+props.tab.machineId+" · "+selected()}</Text>
    </View>:null}
    <Text class="font-mono text-xs text-muted-foreground">{props.tab.root}</Text>
    <Scroll class="max-h-40 shrink rounded-md bg-muted p-2">
      <Text class="text-sm text-foreground">{props.text}</Text>
    </Scroll>
    {reviewing()?<Text class="text-xs text-muted-foreground">{confirm().limit}</Text>:
      chats().length?<Menu popupClass={MENU_POPUP_CLASS+" w-72"} placement="bottom"
        trigger={<Button testID="studio-chat" accessibilityLabel={picker().chooseChat}
          class="border border-border rounded-md px-3 py-2 hover:bg-accent">
          <Text class="text-sm text-foreground truncate">{current()?label(current()!):picker().chooseChat}</Text>
        </Button>}>
        {chats().map(chat=><MenuItem testID={"studio-chat-"+chat.sessionId} class={MENU_ITEM_CLASS}
          onSelect={()=>selected.set(chat.sessionId)}>
          <Text class="text-sm text-popover-foreground truncate">{label(chat)}</Text>
        </MenuItem>)}
      </Menu>:<Text class="text-sm text-muted-foreground">{picker().noChats}</Text>}
    <View class={reviewing()?"flex-row justify-between gap-2":"flex-row justify-end gap-2"}>
      {reviewing()?<Button testID="studio-allow" disabled={!current()}
        onPress={()=>{if(current()) props.finish(selected());}}
        class="rounded-md px-3 py-2 bg-primary disabled:opacity-50">
        <Text class="text-sm text-primary-foreground">{confirm().allow}</Text>
      </Button>:null}
      <Button testID="studio-deny" class="rounded-md px-3 py-2 hover:bg-accent" onPress={()=>props.finish()}>
        <Text class="text-sm text-foreground">{reviewing()?confirm().deny:picker().cancel}</Text>
      </Button>
      {!reviewing()?<Button testID="studio-send" disabled={!current()} onPress={()=>{if(!current()) return;
          if(props.store.settings().pluginConfirmationsOff===true) props.finish(selected());
          else reviewing.set(true);}}
        class="rounded-md px-3 py-2 bg-primary disabled:opacity-50">
        <Text class="text-sm text-primary-foreground">{picker().send}</Text>
      </Button>:null}
    </View>
  </Dialog>;
}
