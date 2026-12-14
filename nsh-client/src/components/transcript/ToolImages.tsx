import { effect, Image, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { LocalDaemon } from "kax-native";
import { imageMimeType } from "../../../../packages/client/src/components/markdown/images";
import { imagesOfToolCall, isDrawnImage, partAttachments, type ToolCallImageSource, type TurnImage } from "../../../../packages/client/src/components/transcript/turnImages";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { FileActions } from "./FileActions";
import { ChatGif, gifSource } from "./ChatGif";

const labels=session.images;
const action="p-2 items-center justify-center hover:bg-accent rounded";

// Keep text and structured tool output, without printing encoded screenshots
// above the images. Unrecognised content stays available as raw output.
export function imageOutput(text:string,raw?:unknown):string {
  const original=raw ?? text;
  if (typeof original==="string" && !original.includes('"image"')) return text;
  try {
    const value=typeof original==="string"?JSON.parse(original):original;
    const blocks=Array.isArray(value)?value:value?.content;
    if (!Array.isArray(blocks)) return text;
    const rest=blocks.filter(block=>block?.type!=="image" ||
      (typeof block.data!=="string" && typeof block.source?.data!=="string"));
    if (rest.length===blocks.length) return text;
    if (!Array.isArray(value) && Object.keys(value).length>1) return JSON.stringify({...value,content:rest},null,2);
    return rest.map(b=>b?.type==="text"?b.text:JSON.stringify(b,null,2)).join("\n");
  } catch { return text; }
}

function tile(store:KaxStore,image:TurnImage) {
  const url=signal("");
  const gif=signal<ReturnType<typeof gifSource>>(undefined);
  const failure=signal("");
  const size=signal({width:0,height:0});
  let generation=0;
  function failed() {failure.set(labels.failed);url.set("");gif.set(undefined);}
  async function load() {
    const request=++generation;
    failure.set("");
    try {
      const mime=image.kind==="inline"?image.mime:imageMimeType(image.path);
      const data=image.kind==="inline"?image.base64:await store.readChatImage(image.path);
      if (request!==generation) return;
      if (!mime || !data) return failed();
      url.set("data:"+mime+";base64,"+data);
      const animation = gifSource(url());
      if (animation) size.set({width:animation.gif.width,height:animation.gif.height});
      gif.set(animation);
    } catch(e) {
      if (request!==generation) return;
      const message=e instanceof Error?e.message:String(e);
      failure.set(message.includes("too large")?labels.tooLarge:message===labels.unavailable?message:labels.failed);
    }
  }
  void load();
  return {image,url,gif,failure,failed,load,size};
}

export function ToolImages(props:{store:KaxStore;id:string;call:ToolCallImageSource;metadata:unknown}) {
  const attachments=partAttachments(props.metadata);
  const files=attachments.filter(a=>!isDrawnImage(a));
  const images=imagesOfToolCall({...props.call,attachments});
  return <ImageStrip store={props.store} id={props.id} images={images} label={labels.toolImages} files={files}/>;
}

export function ImageStrip(props:{store:KaxStore;id:string;images:readonly TurnImage[];label:string;
  files?:ReturnType<typeof partAttachments>}) {
  const files=props.files ?? [];
  const tiles=props.images.map(image=>tile(props.store,image));
  if (!tiles.length && !files.length) return null;
  const index=signal(-1);
  const actual=signal(false);
  const selected=()=>tiles[index()];
  const saveError=signal("");
  const saving=signal(false);
  async function save() {
    const t=selected();
    const url=t?.url();
    if (!url || saving()) return;
    saving.set(true);
    saveError.set("");
    try {await LocalDaemon.saveChatImage(url.slice(5,url.indexOf(";")),url.slice(url.indexOf(",")+1));}
    catch(e) {if (selected()===t) saveError.set(e instanceof Error?e.message:String(e));}
    finally {saving.set(false);}
  }
  function show(i:number) {
    saveError.set("");
    actual.set(false);
    index.set((i+tiles.length)%tiles.length);
  }
  function close(){index.set(-1);}
  effect(()=>{
    if (!selected() || tiles.length<2) return;
    return keymap.bind({left:()=>show(index()-1),right:()=>show(index()+1),escape:close},{when:"always",forFocus:true});
  });
  return <View>
    {tiles.length?<Scroll horizontal class="h-[118px]" accessibilityLabel={props.label}>
      <View class="flex-row gap-2">
        {tiles.map((t,i)=><View class="relative group">
          {t.gif()?<ChatGif source={t.gif()!} id={props.id+"-"+i} name={t.image.name}
            open={()=>show(i)} fallback={()=>t.gif.set(undefined)}/>:
          <Button testID={"image-"+props.id+"-"+i}
          class="w-[152px] h-[112px] rounded-md border border-border bg-muted overflow-hidden items-center justify-center hover:border-primary"
          accessibilityLabel={t.failure()?labels.retry:labels.open.replace("{{name}}",()=>t.image.name)}
          onPress={()=>{if (t.failure()) void t.load();else show(i);}}>
          {t.url()?<Image testID={"image-content-"+props.id+"-"+i} class="w-full h-full object-contain"
            src={t.url()} onLoad={e=>t.size.set(e.size)} onError={t.failed} accessibilityLabel={t.image.name}/>:
            <Text class="text-xs text-muted-foreground text-center">{t.failure()?t.failure()+" · "+labels.retry:labels.loading}</Text>}
          </Button>}
          {t.image.kind==="file"?<View class="absolute top-1 left-1">
            <FileActions store={props.store} file={t.image.path} id={props.id+"-"+i}/>
          </View>:null}
        </View>)}
      </View>
    </Scroll>:null}
    {files.map(a=><Text class="text-xs text-muted-foreground">{(a.name || a.mediaType)+(a.missing?" · "+labels.notKept.other:"")}</Text>)}
    {selected()?<Dialog open onOpenChange={e=>{if(!e.open) close();}} accessibilityLabel={props.label}
      backdropClass="bg-black/80" class="m-auto w-[90%] h-[86%] bg-background rounded-xl p-3 gap-2">
      <View class="flex-row gap-1 items-center">
        <Text class="flex-1 text-foreground text-sm truncate">{selected()?.image.name}</Text>
        <Button class={action} disabled={saving() || !selected()?.url()} onPress={()=>void save()}>
          <Text class="text-xs text-foreground">{labels.download}</Text>
        </Button>
        <Button class={action} onPress={()=>actual.update(v=>!v)}><Text class="text-xs text-foreground">
          {actual()?labels.fitToWindow:labels.actualSize}
        </Text></Button>
        <Button class={action} accessibilityLabel={labels.close} onPress={close}><Icon name="x" size={16}/></Button>
      </View>
      {saveError()?<Text class="text-xs text-destructive">{saveError()}</Text>:null}
      <View class="flex-1 items-center justify-center">
        {selected()?.url()?actual() && selected()?.size().width?
          <Scroll class="w-full h-full" horizontal><Scroll class="h-full">
            <Image style={selected()?.size()} src={selected()?.url()} onError={()=>selected()?.failed()}
              accessibilityLabel={selected()?.image.name}/>
          </Scroll></Scroll>:
          <Image class="w-full h-full object-contain" onError={()=>selected()?.failed()}
          src={selected()?.url()} accessibilityLabel={selected()?.image.name}/>:<Text class="text-xs text-muted-foreground">
          {selected()?.failure()||labels.loading}
        </Text>}
      </View>
      {tiles.length>1?<View class="flex-row items-center justify-center gap-2">
        <Button class={action} accessibilityLabel={labels.previous} onPress={()=>show(index()-1)}><Text class="text-foreground">‹</Text></Button>
        <Text class="text-xs text-foreground">{labels.lightboxPosition.replace("{{index}}",String(index()+1)).replace("{{count}}",String(tiles.length))}</Text>
        <Button class={action} accessibilityLabel={labels.next} onPress={()=>show(index()+1)}><Text class="text-foreground">›</Text></Button>
      </View>:null}
    </Dialog>:null}
  </View>;
}
