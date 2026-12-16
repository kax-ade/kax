import { accountLabels } from "../accountLabels";
import { Image, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { avatarColorIndex, AVATAR_PALETTE } from "../../../packages/client/src/lib/avatar-palette";
import { initials } from "../../../packages/client/src/lib/initials";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";

export function Face(props:{id:string;name:string;picture?:string;size:number;letters?:number}) {
  const color=()=>AVATAR_PALETTE[avatarColorIndex(props.id)]!;
  const failed=signal("");
  return <View accessibilityElementsHidden class="rounded-full overflow-hidden items-center justify-center"
    style={{width:props.size,height:props.size,backgroundColor:color().bg}}>
    {props.picture && props.picture!==failed()?<Image class="w-full h-full object-cover" src={props.picture}
      onError={()=>failed.set(props.picture??"")}/>:
      <Text class="text-white font-semibold" style={{fontSize:Math.round(props.size*0.38)}}>{initials(props.name||props.id,props.letters??2)}</Text>}
  </View>;
}

export function AccountPicture(props:{store:KaxStore;account:RelayAccountSummary}) {
  const {account,store}=props;
  const t=()=>accountLabels(store.settings().locale);
  const {busy,picture,error,run}=store.pictureEditor(account);
  return <View class="flex-row gap-2 items-center">
    <Face name={account.displayName} id={account.userId} size={40} picture={picture()}/>
    <View class="gap-1 flex-1">
      <View class="flex-row gap-2 items-center">
        <Button testID={"picture-"+account.accountId} class="h-7 px-2 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40"
          disabled={account.signedOut||busy()} onPress={()=>void run("select")}>
          <Text class="text-xs text-foreground">{picture()?t().replace:t().upload}</Text>
        </Button>
        {picture()?<Button testID={"remove-picture-"+account.accountId} onPress={()=>void run("remove")}
          disabled={busy()} class="h-7 px-2 justify-center rounded-md hover:bg-accent disabled:opacity-40">
          <Text class="text-xs text-muted-foreground">{t().remove}</Text>
        </Button>:null}
      </View>
      {error()?<Text class="text-xs text-destructive" role="alert">{error()}</Text>:
        <Text class="text-xs text-muted-foreground">{account.signedOut?t().signInPicture:t().visible}</Text>}
    </View>
  </View>;
}
