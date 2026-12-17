import { Clipboard, localeSettings, signal, Text, View } from "nsh";
import { Button, TextView, Tooltip, type TextViewCodeBlock } from "nsh/base";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { misc as en } from "../../../../packages/client/src/i18n/catalogs/en/misc";
import { misc as ja } from "../../../../packages/client/src/i18n/catalogs/ja/misc";
import { misc as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/misc";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { copyRequested } from "../../locale";
import { textMenu } from "../../ui/Input";
import { TOOLTIP_CLASS } from "../../ui/tokens";

export function fenceClipboard(read:()=>string,write:(code:string)=>Promise<string>) {
  const feedback=signal<{code:string;state:"copying"|"copied"|"requested"|"failed"}|null>(null);
  let version=0;
  const state=()=>feedback()?.code===read()?feedback()?.state:undefined;
  async function copy() {
    if (state()==="copying") return;
    const code=read();
    const request=++version;
    feedback.set({code,state:"copying"});
    let result="failed";
    try {result=await write(code);} catch { /* Offer manual selection. */ }
    if (version===request && read()===code) feedback.set({code,state:result==="written"?"copied":result==="requested"?"requested":"failed"});
  }
  return {copy,state};
}

const labels={en,ja,"zh-CN":zh};
// TextView rebuilds the block when its surrounding message changes. Keep
// only the last copied block, never a copy of every rendered transcript.
const recent=new WeakMap<KaxStore,{id:string;code:string;clip:ReturnType<typeof fenceClipboard>}>();
export function fenceRenderer(store:KaxStore,scope:string) {
  let ordinal=0;
  return (block:TextViewCodeBlock)=>{
    const index=ordinal++;
    const id=JSON.stringify([scope,index]);
    const code=block.code;
    const previous=recent.get(store);
    const clip=previous?.id===id && previous.code===code?previous.clip:
      fenceClipboard(()=>code,value=>Clipboard.writeText(value));
    return <FenceCopy store={store} block={block} index={index} state={clip.state} copy={()=>{
      recent.set(store,{id,code,clip});
      void clip.copy();
    }}/>;
  };
}

function FenceCopy(props:{store:KaxStore;block:TextViewCodeBlock;index:number;state:ReturnType<typeof fenceClipboard>["state"];copy:()=>void}) {
  const locale=()=>resolveLocale(props.store.settings().locale,localeSettings().languages);
  const t=()=>labels[locale()].codeBlock;
  const requested=()=>copyRequested(props.store.settings().locale);
  const state=()=>props.state();
  const failed=()=>state()==="failed";
  return <View class="rounded-md overflow-hidden border border-divider">
    <View class="flex-row items-center gap-2 px-3 py-1 bg-muted">
      <Icon name="fileCode" size={16} tone="muted"/>
      <Text class="flex-1 text-xs text-muted-foreground font-mono truncate">{props.block.language || t().languageCode}</Text>
      {failed()?<Text role="alert" class="shrink text-xs text-destructive">{t().failed}</Text>:
        state()?<Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{state()==="copied"?t().copied:state()==="requested"?requested():t().copying}</Text>:null}
      <Button testID={"copy-fence-"+props.index} class="w-7 h-7 items-center justify-center rounded hover:bg-accent"
        disabled={state()==="copying"} accessibilityLabel={t().copyAria} onPress={props.copy}
        tooltip={<Tooltip placement="bottom" class={TOOLTIP_CLASS}>
          <Text class="text-xs text-popover-foreground">{failed()?t().failed:t().copyAria}</Text>
        </Tooltip>}>
        <Icon name={failed()?"warning":state()==="copied"?"check":state()==="copying"?"loader":"copy"} size={14} tone={failed()?"warn":"muted"}/>
      </Button>
    </View>
    <TextView {...textMenu(()=>props.block.code)} testID={"fence-text-"+props.index}
      selectable codeBlockLanguageLabel={false} document={{blocks:[{...props.block,type:"codeBlock"}]}}/>
  </View>;
}
