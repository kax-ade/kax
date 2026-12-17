import { cleanup, Clipboard, effect, Image, keymap, Scroll, signal, Text, View, type ViewRef, type ContextMenuEvent } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Dialog, Tooltip } from "nsh/base";
import { commonCatalog, sessionCatalog } from "../../locale";
import { LocalDaemon } from "kax-native";
import { imageMimeType } from "../../../../packages/client/src/components/markdown/images";
import { imagesOfToolCall, isDrawnImage, partAttachments, type ToolCallImageSource, type TurnImage } from "../../../../packages/client/src/components/transcript/turnImages";
import type { KaxStore } from "../../store";
import { mediaPath } from "../../videoMentions";
import type { ImageReferenceTab } from "../../workspace";
import { Icon } from "../../ui/icons";
import { MAX_ATTACHMENT_BYTES } from "../../attachments";
import { FileActions, type FileReveal } from "./FileActions";
import { ImageEvidence } from "./ImageEvidence";
import { ChatGif, gifSource } from "./ChatGif";
import { extensionOf, formatSize, missingKey } from "../../../../packages/client/src/components/chatImages/attachmentLabels";
import { baseName } from "../../../../packages/client/src/components/transcript/turnImages";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const imageLabels=(store:KaxStore)=>sessionCatalog(store.settings().locale).images;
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

type GalleryImage=TurnImage & {alt?:string};
type RowItem=GalleryImage | {kind:"other";render:()=>ReturnType<typeof View>};

function tile(store:KaxStore,image:GalleryImage) {
  const owner=store.imageOwner();
  const machine=store.activeSession()?.machineId ?? "";
  const path=image.kind==="file"?mediaPath(image.path,store.activeSession()?.cwd??""):undefined;
  const url=signal("");
  // The menu and Save As share the bytes that produced the current tile.
  let source:{mime:string;payload:string;bytes:number}|undefined;
  const gif=signal<ReturnType<typeof gifSource>>(undefined);
  const issue=signal<"failed"|"unavailable"|"tooLarge"|"timedOut"|"denied"|"missing"|undefined>(undefined);
  const failure=()=>{
    const key=issue();
    if (!key) return "";
    return imageLabels(store)[key].replace("{{machine}}",()=>machine)+(key==="missing" && path?" \u00b7 "+path:"");
  };
  let generation=0;
  function failed() {issue.set("failed");url.set("");gif.set(undefined);}
  async function load() {
    const request=++generation;
    issue.set(undefined);
    try {
      if (owner!==store.imageOwner() || (!owner && image.kind==="file")) return issue.set("unavailable");
      const mime=image.kind==="inline"?image.mime:image.mime || imageMimeType(image.path);
      const data=image.kind==="inline"?image.base64:path && await store.readChatImage(path);
      if (request!==generation) return;
      const type=mime?.split(";")[0].trim().toLowerCase();
      if (!type || !/^image\/[a-z0-9.+-]+$/.test(type) || !data) return failed();
      const bytes=Math.floor(data.replace(/=+$/,"").length*3/4);
      if (!bytes) return failed();
      source={mime:type,payload:data,bytes};
      url.set("data:"+type+";base64,"+data);
      const animation = gifSource(url());
      gif.set(animation);
    } catch(e) {
      if (request!==generation) return;
      const message=e instanceof Error?e.message:String(e);
      issue.set(/too large|EFBIG/i.test(message)?"tooLarge":
        /timed out|ETIMEDOUT/i.test(message)?"timedOut":
        /permission|denied|EACCES|EPERM/i.test(message)?"denied":
        /not found|ENOENT|ENOTDIR/i.test(message)?"missing":"failed");
    }
  }
  void load();
  effect(()=>{
    if (owner===store.imageOwner()) return;
    generation++;
    url.set("");
    gif.set(undefined);
    issue.set("unavailable");
  });
  const reveal=signal<FileReveal|undefined>(undefined);
  return {image,reveal,source:()=>url()?source:undefined,label:image.alt?.trim() || image.name,owner,path,url,gif,failure,failed,load};
}

function ZoomPicture(props:{store:KaxStore;url:string;name:string;id:string;actual:boolean;context?:(e:ContextMenuEvent)=>void;toggle:()=>void;failed:()=>void}) {
  const labels=()=>imageLabels(props.store);
  const size=signal({width:0,height:0});
  const label=()=>props.actual?labels().fitToWindow:labels().actualSize;
  return <View class="flex-1 items-center justify-center overflow-hidden">
    {props.actual && size().width?
      <Scroll class="w-full h-full" horizontal contentClass="min-w-full items-center justify-center">
        <Scroll class="h-full" contentClass="min-h-full items-center justify-center">
        <Button testID={props.id} onContextMenu={props.context} accessibilityLabel={label()} onPress={props.toggle} style={size()}>
          <Image style={size()} src={props.url} onError={props.failed} accessibilityLabel={props.name}/>
        </Button>
      </Scroll></Scroll>:
      <Button testID={props.id} onContextMenu={props.context} class="w-full h-full"
        style={size().width?{maxWidth:size().width,maxHeight:size().height}:{}}
        accessibilityLabel={label()} onPress={props.toggle}>
        <Image class="w-full h-full object-contain" onLoad={e=>size.set(e.size)} src={props.url}
          onError={props.failed} accessibilityLabel={props.name}/>
      </Button>}
  </View>;
}

function imageMenu(store:KaxStore,event:ContextMenuEvent,actions:{
  url:string;current:()=>boolean;open:()=>void;save:()=>void;saving:boolean;
  report:(message:string)=>void;reveal?:()=>FileReveal|undefined;attach?:(()=>void);
}) {
  const t=commonCatalog(store.settings().locale).contextMenu;
  const current=actions.current;
  if (!current()) return;
  const failed=(label:string)=>actions.report(t.failed.replace("{{action}}",label));
  const reveal=actions.reveal?.();
  void Menu.popup([
    {label:t.openTab,onSelect:()=>{if(current()) actions.open();}},
    reveal && {label:t.openExplorer,disabled:reveal.busy,onSelect:()=>{if(current()) actions.reveal?.()?.run();}},
    {type:"separator"},
    {label:t.copy,onSelect:()=>{if(current()) void Clipboard.writeImage(actions.url).catch(()=>failed(t.copy));}},
    {label:t.addToChat,disabled:!actions.attach,onSelect:()=>{if(current()) actions.attach?.();}},
    {type:"separator"},
    {label:t.download,disabled:actions.saving,onSelect:()=>{if(current()) actions.save();}},
  ],event.pagePosition).catch(()=>failed(t.label));
}

export function ImagePane(props:{tab:ImageReferenceTab;store:KaxStore}) {
  const labels=()=>imageLabels(props.store);
  const actual=signal(false);
  const broken=signal(false);
  const toggle=()=>actual.update(v=>!v);
  const label=()=>props.tab.path ?? props.tab.title;
  const saving=signal(false);
  const failure=signal("");
  let live=true;
  cleanup(()=>{live=false;});
  function context(event:ContextMenuEvent) {
    const {tab,store}=props;
    failure.set("");
    const current=()=>live && !broken() && store.activeReferenceTab()===tab && store.imageOwner()===tab.owner;
    const report=(message:string)=>{if(current()) failure.set(message);};
    // A reference pane has no enclosing chat field. Never infer a draft from the focused chat.
    imageMenu(store,event,{url:tab.url,current,report,saving:saving(),
      open:()=>store.selectReferenceTab(tab.id),
      save:async()=>{
        if(saving()) return;
        const prefix=/^data:(image\/[a-z0-9.+-]+);base64,/i.exec(tab.url);
        if(!prefix) return report(labels().failed);
        failure.set("");
        saving.set(true);
        try {await LocalDaemon.saveChatImage(prefix[1],tab.url.slice(prefix[0].length));}
        catch(error) {report(error instanceof Error?error.message:String(error));}
        finally {if(live) saving.set(false);}
      },
    });
  }
  return <View class="flex-1 bg-background">
    <View class="h-8 flex-row items-center border-b border-divider px-3 gap-2">
      <View class="flex-1" tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{label()}</Text></Tooltip>}>
        <Text class="font-mono text-xs text-muted-foreground truncate">{label()}</Text>
      </View>
      {!broken() && props.store.evidenceTarget()?<ImageEvidence store={props.store} tab={props.tab}/>:null}
      <Button testID="image-pane-zoom" accessibilityState={{selected:actual()}} class={action+" flex-row gap-1"} disabled={broken()} onPress={toggle}>
        {actual()?<Icon name="minimize" size={14}/>:<Icon name="maximize" size={14}/>}
        <Text class="text-xs text-foreground">{actual()?labels().fitToWindow:labels().actualSize}</Text>
      </Button>
    </View>
    {failure()?<Text role="alert" class="text-xs text-destructive">{failure()}</Text>:null}
    <View class="flex-1 p-4">
      {broken()?<Text class="text-xs text-destructive">{labels().failed}</Text>:
        <ZoomPicture store={props.store} id="image-pane-picture" context={context} url={props.tab.url} name={props.tab.title} actual={actual()}
          toggle={toggle} failed={()=>broken.set(true)}/>}
    </View>
  </View>;
}

export function ToolImages(props:{store:KaxStore;id:string;call:ToolCallImageSource;metadata:unknown}) {
  const attachments=partAttachments(props.metadata);
  const files=attachments.filter(a=>!isDrawnImage(a));
  const images=imagesOfToolCall({...props.call,attachments});
  return <ImageStrip store={props.store} id={props.id} images={images} label={imageLabels(props.store).toolImages} files={files}/>;
}

function AttachedFile(props:{store:KaxStore;id:string;file:ReturnType<typeof partAttachments>[number]}) {
  const store=props.store;
  const labels=()=>imageLabels(store);
  const file=props.file;
  const owner=store.imageOwner();
  const chat=store.activeSession;
  const path=()=>file.path && chat()?.origin?mediaPath(file.path,chat()?.cwd??""):undefined;
  const mime=file.mediaType.split(";")[0].trim().toLowerCase();
  const fallback=()=>mime.startsWith("image/")?labels().imageFallback:labels().fileFallback;
  const name=()=>file.name??(file.path?baseName(file.path):fallback()+"."+extensionOf(mime));
  const detail=file.mediaType+(file.size===undefined?"":" · "+formatSize(file.size));
  const reason=missingKey(file.missing??"").slice("session.images.notKept.".length) as keyof ReturnType<typeof imageLabels>["notKept"];
  const missing=!file.path && file.base64===undefined;
  const saving=signal(false);
  const error=signal("");
  const current=()=>!!owner && owner===store.imageOwner();
  async function open() {
    if (saving() || !current()) return;
    saving.set(true);
    error.set("");
    try {
      const target=path(),session=chat();
      if (target && session?.origin) await store.openFileInReference(target,undefined,session.origin,session.machineId);
      else if (file.base64!==undefined) await LocalDaemon.saveChatAttachment(name(),file.base64);
    } catch (err) {
      if (current()) error.set(err instanceof Error?err.message:String(err));
    } finally {saving.set(false);}
  }
  const chip="flex-row items-center gap-1.5 rounded-md bg-accent px-2 py-1 max-w-full";
  const tooltip=<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground max-w-[420px]">{path()??file.path??detail}</Text></Tooltip>;
  return <View class="max-w-full">
    {missing || (file.path && !path())?<View class={chip} tooltip={tooltip}>
      <Icon name={missing?"fileMinus":"fileCode"} size={14}/>
      <Text class="text-xs text-muted-foreground shrink truncate">{missing?name()+" — "+labels().notKept[reason]:name()}</Text>
    </View>:<Button testID={"attached-"+props.id} class={chip+" hover:bg-row-hover"} tooltip={tooltip}
      accessibilityLabel={path()?name():labels().saveFile.replace("{{name}}",name)} disabled={saving() || !current()} onPress={()=>void open()}>
      <Icon name="fileCode" size={14}/>
      <Text class="text-xs text-foreground shrink truncate">{name()}</Text>
    </Button>}
    {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
  </View>;
}

export function ImageStrip(props:{store:KaxStore;id:string;images:readonly RowItem[];label:string;size?:"row"|"inline";
  files?:ReturnType<typeof partAttachments>}) {
  const viewerAction="size-9 items-center justify-center rounded-md hover:bg-white/15 focus:bg-white/15 disabled:opacity-40";
  let closeButton:ViewRef|undefined;
  const hint=(label:()=>string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label()}</Text></Tooltip>;
  const zoomLabel=()=>actual()?labels().fitToWindow:labels().actualSize;
  const labels=()=>imageLabels(props.store);
  const openLabel=()=>commonCatalog(props.store.settings().locale).contextMenu.openTab;
  const files=props.files ?? [];
  if (!props.images.length && !files.length) return null;
  const tiles:ReturnType<typeof tile>[]=[];
  const entries=props.images.map(image=>{
    if (image.kind==="other") return image;
    const t=tile(props.store,image);
    const i=tiles.push(t)-1;
    return {kind:"tile" as const,t,i};
  });
  const index=signal(-1);
  const actual=signal(false);
  const selected=()=>tiles[index()];
  const saveError=signal("");
  const saving=signal(false);
  async function save(t=selected()) {
    const source=t?.source();
    if (!source || saving()) return;
    saving.set(true);
    saveError.set("");
    try {await LocalDaemon.saveChatImage(source.mime,source.payload);}
    catch(e) {report(t,e instanceof Error?e.message:String(e));}
    finally {saving.set(false);}
  }
  let live=true;
  cleanup(()=>{live=false;});
  function report(t:ReturnType<typeof tile>,message:string) {
    if (!live || t.owner!==props.store.imageOwner()) return;
    if (selected()===t) saveError.set(message);
    else props.store.workspaceNotice.set(message);
  }
  function menu(t:ReturnType<typeof tile>,event:ContextMenuEvent) {
    const store=props.store;
    const url=t.url();
    const source=t.source();
    const owner=t.owner;
    if (!source || !url || !owner || owner!==store.imageOwner()) return;
    const target=store.composerFiles.key();
    const viewer=selected();
    const context=store.activeSession()?.origin;
    if (!context) return;
    const connection=store.pluginContext(context);
    const current=()=>live && selected()===viewer && t.source()===source && owner===store.imageOwner() &&
      target===store.composerFiles.key() && connection===store.pluginContext(context) && !store.draftMode() && !store.activeWorkspacePage();
    if (!current()) return;
    const attachable=()=>current() && !store.composerBlock() && !store.sending() &&
      !store.providerFork.draft() && !store.assistance.planLocked();
    function attach() {
      if (!attachable()) return;
      if (!source || source.bytes>MAX_ATTACHMENT_BYTES) return report(t,imageLabels(store).tooLarge);
      const file={id:Date.now()+"-"+Math.random().toString(36).slice(2,8),name:t.image.name,
        type:source.mime,payload:source.payload,bytes:source.bytes};
      store.composerFiles.update(files=>[...files,file],target);
    }
    imageMenu(store,event,{url,current,open:()=>open(t),save:()=>void save(t),saving:saving(),
      report:message=>report(t,message),reveal:t.reveal,attach:attachable()?attach:undefined});
  }
  function show(i:number) {
    saveError.set("");
    actual.set(false);
    index.set((i+tiles.length)%tiles.length);
  }
  function close(){index.set(-1);}
  function open(t:ReturnType<typeof tile>) {
    if (props.store.openImage(t.owner,t.image.name,t.url(),t.path)) close();
    else if (!selected()) props.store.workspaceNotice.set(labels().openInPanelFailed);
    else saveError.set(labels().openInPanelFailed);
  }
  effect(()=>{
    if (!selected() || tiles.length<2) return;
    return keymap.bind({left:()=>show(index()-1),right:()=>show(index()+1),escape:close},{when:"always",forFocus:true});
  });
  return <View>
    {entries.length?<View class="flex-row flex-wrap gap-2 items-start" role="group" accessibilityLabel={props.label}>
      {entries.map(entry=>{
        if (entry.kind==="other") return entry.render();
        const {t,i}=entry;
        return <View onContextMenu={event=>menu(t,event)} class={props.size==="row"?"relative group flex-1 min-w-44 max-w-96 h-44":
          props.size==="inline"?"relative group w-[420px] max-w-full h-60":"relative group w-[152px] h-[112px]"}>
          {t.gif()?<ChatGif store={props.store} source={t.gif()!} id={props.id+"-"+i} name={t.label}
            open={()=>show(i)} fallback={()=>t.gif.set(undefined)}/>:
          <Button testID={"image-"+props.id+"-"+i}
          class="w-full h-full rounded-md border border-border bg-muted overflow-hidden items-center justify-center hover:border-primary"
          accessibilityLabel={t.failure()?labels().retry:labels().open.replace("{{name}}",()=>t.label)}
          onPress={()=>{if (t.failure()) void t.load();else show(i);}}>
          {t.url()?<Image testID={"image-content-"+props.id+"-"+i} class="w-full h-full object-contain"
            src={t.url()} onError={t.failed} accessibilityLabel={t.label}/>:
            <Text class="text-xs text-muted-foreground text-center">{t.failure()?t.failure()+" · "+labels().retry:labels().loading}</Text>}
          </Button>}
          {t.owner && t.url()?<Button testID={"image-tab-"+props.id+"-"+i} accessibilityLabel={openLabel()}
            class="absolute top-1 right-1 rounded-md p-1.5 bg-background border border-border opacity-0 pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100"
            tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{openLabel()}</Text></Tooltip>}
            onPress={()=>open(t)}><Icon name="split" size={15}/></Button>:null}
          {t.image.kind==="file"?<View class="absolute top-1 left-1">
            <FileActions store={props.store} file={t.image.path} bindReveal={t.reveal.set} id={props.id+"-"+i}/>
          </View>:null}
        </View>;
      })}
    </View>:null}
    {files.length?<View class={"flex-row flex-wrap gap-1.5"+(props.id.startsWith("user-")?" justify-end":"")} accessibilityLabel={labels().files}>
      {files.map((file,i)=><AttachedFile store={props.store} id={props.id+"-"+i} file={file}/>)}
    </View>:null}
    {selected()?<Dialog open animation="none" autoFocus={false} onOpen={()=>closeButton?.focus()} onOpenChange={e=>{if(!e.open) close();}} accessibilityLabel={selected()?.label}
      backdropClass="bg-black/85" class="w-full h-full">
      <View class="flex-row h-12 gap-2 items-center px-3">
        <Text class="flex-1 text-white text-sm truncate">{selected()?.label}</Text>
        {tiles.length>1?<Text class="text-xs text-white/70">{labels().lightboxPosition.replace("{{index}}",String(index()+1)).replace("{{count}}",String(tiles.length))}</Text>:null}
        <Button testID="lightbox-zoom" class={viewerAction} disabled={!selected()?.url()} accessibilityLabel={zoomLabel()}
          tooltip={hint(zoomLabel)} accessibilityState={{selected:actual()}} onPress={()=>actual.update(v=>!v)}>
          {actual()?<Icon name="minimize" tone="white" size={16}/>:<Icon name="maximize" tone="white" size={16}/>}
        </Button>
        {selected()?.url()?<Button testID="lightbox-download" class={viewerAction} disabled={saving()} accessibilityLabel={labels().download}
          tooltip={hint(()=>labels().download)} onPress={()=>void save()}><Icon name="download" tone="white" size={16}/></Button>:null}
        {selected()?.owner?<Button testID="lightbox-open-tab" class={viewerAction} disabled={!selected()?.url()} accessibilityLabel={openLabel()}
          tooltip={hint(openLabel)} onPress={()=>{const t=selected();if(t) open(t);}}><Icon name="split" tone="white" size={16}/></Button>:null}
        <Button ref={v=>{closeButton=v;}} testID="lightbox-close" class={viewerAction} accessibilityLabel={labels().close} onPress={close}>
          <Icon name="x" tone="white" size={16}/>
        </Button>
      </View>
      {selected()?.reveal()?.failure?<Text testID="lightbox-reveal-error" role="alert" class="px-3 text-xs text-white">{selected()?.reveal()?.failure}</Text>:null}
      {saveError()?<Text role="alert" class="px-3 text-xs text-white">{saveError()}</Text>:null}
      <View testID="lightbox-stage" class="flex-1 flex-row items-center" onPress={close} focusable={false}>
        <View class="w-14 items-center">
          {tiles.length>1?<Button testID="lightbox-previous" class={viewerAction} accessibilityLabel={labels().previous}
            tooltip={hint(()=>labels().previous)} onPress={()=>show(index()-1)}><Icon name="chevronLeft" tone="white" size={20}/></Button>:null}
        </View>
        <View class="flex-1 h-full pb-6">
          {(()=>{
            const t=selected();
            return t?.url()?<ZoomPicture store={props.store} id="lightbox-picture" context={event=>menu(t,event)} url={t.url()} name={t.label}
              actual={actual()} toggle={()=>actual.update(v=>!v)} failed={t.failed}/>:
              <View class="flex-1 items-center justify-center">
                <Text role={t?.failure()?"alert":"text"} accessibilityLiveRegion={t?.failure()?"assertive":"polite"} class="text-xs text-white">{t?.failure()||labels().loading}</Text>
              </View>;
          })()}
        </View>
        <View class="w-14 items-center">
          {tiles.length>1?<Button testID="lightbox-next" class={viewerAction} accessibilityLabel={labels().next}
            tooltip={hint(()=>labels().next)} onPress={()=>show(index()+1)}><Icon name="chevronRight" tone="white" size={20}/></Button>:null}
        </View>
      </View>
    </Dialog>:null}
  </View>;
}
