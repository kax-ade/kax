import { cleanup, Image, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { classifyImage } from "../../../packages/client/src/components/markdown/images";
import { workbench } from "../../../packages/client/src/i18n/catalogs/en/workbench";
import type { KaxStore } from "../store";
import type { FileReferenceTab } from "../workspace";
import { linkPreviews } from "./transcript/ChatLinkPreview";
import { fenceRenderer } from "./transcript/FenceCopy";

const t=workbench.markdownPane;
type Props={store:KaxStore;tab:FileReferenceTab};
export function MarkdownModes(props:Props) {
  return <View accessibilityLabel={t.groupAria} class="flex-row items-center gap-1">
    {(["source","preview"] as const).map(mode=>{
      const selected=()=>(props.tab.markdownMode ?? "preview")===mode;
      return <Button testID={"markdown-"+mode} accessibilityState={{selected:selected()}}
        class={"px-2 py-1 rounded "+(selected()?"bg-accent":"hover:bg-muted")}
        onPress={()=>props.store.setMarkdownMode(mode)}>
        <Text class={selected()?"text-xs font-medium text-foreground":"text-xs text-muted-foreground"}>
          {mode==="source"?t.modeSource:t.modePreview}
        </Text>
      </Button>;
    })}
  </View>;
}

function DocumentImage(props:Props & {src:string;alt?:string}) {
  const label=props.alt || props.src;
  const path=props.tab.path.replace(/\\/g,"/");
  const windows=/^[A-Za-z]:\//.test(path);
  const base="kax://document"+(path.startsWith("/")?"":"/")+path.split("/").map(encodeURIComponent).join("/");
  const target=classifyImage(props.src,base);
  if (target.kind==="remote") return <Button onPress={()=>props.store.openLinkInReference(target.url)}>
    <Text class="text-primary underline">{label}</Text>
  </Button>;
  const fallback=<Text class="text-xs text-muted-foreground">{"[image: "+label+"]"}</Text>;
  if (target.kind!=="local") return fallback;
  let local:string;
  try {local=decodeURIComponent(new URL(target.uri).pathname);}
  catch {return fallback;}
  if (windows && /^\/[a-z]:\//i.test(local)) local=local.slice(1);
  if (/^[\\/]{2}/.test(local) || local.includes("\\")) return fallback;
  if (!windows && !path.startsWith("/") && !props.src.startsWith("/")) local=local.slice(1);
  const src=signal("");
  let live=true;
  cleanup(()=>{live=false;});
  void props.store.readDocumentImage(props.tab,local).then(data=>{
    if (live) src.set("data:"+target.mime+";base64,"+data);
  }).catch(()=>{});
  return <>{src()?<Image class="w-[480px] max-w-full h-[240px] object-contain" src={src()}
    accessibilityLabel={label} onError={()=>src.set("")}/>:fallback}</>;
}

export function MarkdownDocument(props:Props) {
  const doc=linkPreviews(TextView.parse(props.tab.content),false);
  return <Scroll testID="markdown-document" class="flex-1" contentClass="px-6 py-4 items-center">
    <View selectable class="w-full max-w-3xl">
      <TextView selectable document={doc} renderCodeBlock={fenceRenderer(props.store,props.tab.id)}
        renderImage={image=><DocumentImage store={props.store} tab={props.tab} src={image.src} alt={image.alt}/>}
        onLinkPress={e=>{if (/^https?:/i.test(e.url)) props.store.openLinkInReference(e.url);}}/>
    </View>
  </Scroll>;
}
